import WebSocket, { type RawData } from "ws";
import type { Logger } from "../../logger";
import { containsWakePhrase } from "../../../shared/wake";
import { geminiRealtimeInput } from "./turn-settings";
import { createTurnTaking, type TurnTaking, type TurnTakingHooks } from "./turn-watcher";
import {
  CLIENT_INPUT_RATE,
  env,
  type EngineConfig,
  type EngineEvents,
  type ReplyAnswers,
  type VoiceEngine
} from "./engine";

/**
 * Engine for Google's Gemini Live API (BidiGenerateContent over WebSocket).
 *
 * Gemini decides on its own when the wearer has finished and answers
 * immediately, so the relay's wake-word gate withholds unaddressed replies
 * rather than preventing them (`responseMode: "auto"`). It reports no explicit
 * "speech started": the first transcription fragment after a finished turn, or
 * an `interrupted` notice, is what opens a new wearer turn here.
 *
 * With the relay's own turn detector (./turn-watcher.ts) Gemini's detection is
 * switched off for the connection: the relay says where the user's speech
 * begins and ends (`activityStart`, `activityEnd`), and only the audio in
 * between is sent.
 */

const DEFAULT_URL =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";

/** Gemini Live documents a frame a second; a timer that fires at 990 ms is still that. */
const MIN_GEMINI_FRAME_GAP_MS = 900;
// How long after a tool's result Gemini's continuation of it may take to begin. It starts like any
// answer, typically within a second or two of the result; past 5 s none is coming (the reply that
// asked had nothing more to say), and a reply that begins then answers something the user said.
const TOOL_CONTINUATION_MS = 5_000;
// With a wake word, how long a message typed after speech Gemini has not answered yet waits for that
// answer to begin. Gemini begins to answer within a second or two of the end of what it heard; past
// this it is not answering it (a noise), or the user is still speaking, and the message goes.
const SPOKEN_ANSWER_WAIT_MS = 3_000;
// With Gemini's own detection, how long the words of a turn stand with no answer begun before the
// turn is taken to be over unanswered (a noise, or nothing Gemini would say anything to). Left open,
// the words of the next turn, however much later, would run on from them.
const UNANSWERED_TURN_MS = 8_000;
// How long after a message is sent Gemini's answer to it may begin. Like a tool's continuation, it
// begins within a second or two; a reply that begins later answers something the user said after it.
const TYPED_ANSWER_MS = 5_000;
// The longest a line the relay asks Gemini to say waits for what Gemini owes from before it (a line with
// an expiry, until then). Sent while Gemini still owes an answer to speech, the line's reply could not be
// told from that answer: past this it is not said.
const LINE_WAIT_MS = 20_000;
// With Gemini's own detection, how long after an answer is over the words of what it answered may still
// come, where none came before (Gemini writes down what it heard within a second or two, as a rule before
// it has finished answering it). Past this, words are of speech since.
const LATE_WORDS_MS = 5_000;

type ServerMessage = {
  setupComplete?: unknown;
  serverContent?: {
    modelTurn?: { parts?: Array<{ inlineData?: { data?: string }; text?: string }> };
    inputTranscription?: { text?: string };
    outputTranscription?: { text?: string };
    interrupted?: boolean;
    turnComplete?: boolean;
    generationComplete?: boolean;
  };
  goAway?: { timeLeft?: string };
  error?: { message?: string };
  toolCall?: { functionCalls?: Array<{ id?: string; name?: string; args?: Record<string, unknown> }> };
  toolCallCancellation?: { ids?: string[] };
};

// Gemini's function declarations take the OpenAPI subset of JSON Schema.
// These keywords are rejected there, so they are dropped on the way out.
const UNSUPPORTED_SCHEMA_KEYS = new Set([
  "$schema",
  "$id",
  "$ref",
  "$defs",
  "definitions",
  "additionalProperties",
  "patternProperties",
  "unevaluatedProperties",
  "const",
  "examples",
  "default"
]);

/** A JSON Schema reduced to what Gemini function declarations accept. Exported for tests. */
export function geminiSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(geminiSchema);
  if (!schema || typeof schema !== "object") return schema;
  const output: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema as Record<string, unknown>)) {
    if (UNSUPPORTED_SCHEMA_KEYS.has(key)) continue;
    // `properties` maps names to schemas; its keys are not schema keywords.
    if (key === "properties" && value && typeof value === "object" && !Array.isArray(value)) {
      output[key] = Object.fromEntries(
        Object.entries(value as Record<string, unknown>).map(([name, child]) => [name, geminiSchema(child)])
      );
    } else output[key] = geminiSchema(value);
  }
  return output;
}

/** What Gemini wants as a function response: an object. */
function functionResponse(output: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(output);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    return { result: parsed };
  } catch {
    return { result: output };
  }
}

function rawToString(raw: RawData): string {
  if (typeof raw === "string") return raw;
  if (Array.isArray(raw)) return Buffer.concat(raw).toString("utf8");
  return Buffer.from(raw as ArrayBuffer).toString("utf8");
}

/**
 * Strips the API key from text about this engine's connection. The key rides
 * in the WebSocket URL (`?key=`), and a malformed URL, a socket error or a
 * close reason can quote that URL; the text is then logged and shown to the
 * connected client, and in Max Cloud the key is a customer's. Both the raw and
 * URL-encoded forms are removed, and any `key=` parameter whatever its value.
 * Exported for tests.
 */
export function redactGeminiSecrets(text: string, secrets: string[]): string {
  let redacted = text;
  for (const secret of secrets) {
    if (!secret) continue;
    for (const form of new Set([secret, encodeURIComponent(secret)]))
      redacted = redacted.split(form).join("[redacted]");
  }
  return redacted.replace(/([?&]key=)[^&\s"'#]+/gi, "$1[redacted]");
}

export function geminiConfigured(): boolean {
  return Boolean(env("GEMINI_API_KEY", "GOOGLE_API_KEY"));
}

export function createGeminiLiveEngine(
  log: Logger,
  createSocket: (url: string) => WebSocket = (url) => new WebSocket(url),
  /** Overrides GEMINI_API_KEY (a Max Cloud project brings its own). */
  apiKeyOverride?: string,
  /** Overrides the gender-based voice (a Max Cloud project picks one). */
  voiceOverride?: string,
  /** The relay's own turn detector, when one is set up. Replaced in tests. */
  turnTaking: (log: Logger, hooks: TurnTakingHooks) => TurnTaking = createTurnTaking
): VoiceEngine {
  let socket: WebSocket | undefined;
  let events: EngineEvents | undefined;
  let closedByRelay = false;
  let ready = false;
  let lastVideoAt = 0;
  let replying = false;
  let riderText = "";
  let riderOpen = false;
  /** When the open turn began, used to bound a wait behind talk that brings no words. */
  let riderOpenedAt = 0;
  /** The open turn is one Gemini has begun to answer before any of its words came (opened quietly,
   *  for its words): it is not being spoken any more. */
  let riderAnswered = false;
  /** The reply began before any words of the turn it answers were transcribed. Gemini's
   *  transcription of that turn may still come while the reply plays: those words are the
   *  answered turn's, and are its final transcript once the reply ends or the user speaks again. */
  let lateWords = false;
  /** With Gemini's own detection: the answer to a turn none of whose words had come is over, and the turn
   *  was settled with none. Gemini may still write them down, until this time (LATE_WORDS_MS): the next turn
   *  opened may begin with them, and Gemini gives no start of speech to tell them from its own
   *  (onTurnAfterAnswer). */
  let afterAnswerUntil = 0;
  /** The session decides from the words whether a reply was meant for the assistant (EngineConfig.wakeWord). */
  let waitForWords = false;
  /** The relay typed a turn (sendTyped) that Gemini has not begun to answer: the next reply to begin
   *  answers it, not a turn the user spoke. Only a reply that begins consumes it. */
  let typedPending = false;
  /** A tool's result went to Gemini, and nothing of what it makes of it has come yet: until this time
   *  (Date.now()), 0 when none is awaited. Gemini continues from a result, in the reply that asked or
   *  in a new one: the first content after it, either way, is that continuation, not an answer to a
   *  turn the user spoke. Past TOOL_CONTINUATION_MS none is coming. */
  let toolAnsweredUntil = 0;
  /** Until when what Gemini makes of a tool's result may still begin, whatever the user said since:
   *  a message waits that long, as it may be taken for that (see typeText). */
  let continuationUntil = 0;
  /** Results whose continuation has not begun (several tool rounds may be outstanding at once). */
  let continuationsOwed = 0;
  /** A typed turn replaced a spoken one that was in progress (its words coming, or the relay's
   *  detector hearing it), and the user has not been heard to start speaking since: what Gemini still
   *  transcribes is the audio sent before it, that turn's words, and is not reported. A typed turn
   *  that replaced nothing sets nothing. Ended by the relay's detector hearing a new turn; with
   *  Gemini's own detection, by Gemini saying the user spoke over a reply (`interrupted`) or by the
   *  end of the reply to the typed turn (`turnComplete`). */
  let typedOverWords = false;
  /** The reply to the typed turn that set typedOverWords has begun: its end ends that. A message typed
   *  after it, with no spoken turn to replace, does not put that end off. */
  let typedOverAnswering = false;
  /**
   * With a wake word, a message was typed, and what Gemini transcribes may still be of speech from
   * before it: a turn opened then is judged as such (onTurnBeforeTyped). Only read with Gemini's own
   * detection (the relay's detector says when each turn begins): until Gemini says
   * the user spoke over a reply (`interrupted`), or else through the message's reply ("waiting",
   * "answering"), and through the reply after it, if one begins within TOOL_CONTINUATION_MS
   * ("after", until typedSpanUntil, then "next"): Gemini answers speech it had before the message
   * after the message's own answer, and writes its words down while it does. A reply that continues
   * from the message's tool results is "answering" again, and ends in "after" unless the words that
   * came as it played named the assistant (replyNamed), when it ends the span.
   */
  let typedSpan: "none" | "waiting" | "answering" | "after" | "next" = "none";
  let typedSpanUntil = 0;
  /** With the relay's detector: Gemini was sent the end of a spoken activity (or of a noise), and has
   *  not begun to answer it. With its own detection: a message was typed while the words of a turn
   *  were in that Gemini had not begun to answer. */
  let activityOwed = false;
  /** The turn whose words a typed message replaced still waits for Gemini's answer or its unanswered deadline. */
  let unansweredWords = false;
  /** A message (or a line) was sent that Gemini has not begun to answer. With an activity owed too,
   *  the reply that begins answers one of the two, and which is not known: the other is still owed. */
  let typedOwed = false;
  /** From when Gemini could answer the last message (or line) sent: when it was sent, or when the user's
   *  activity it came before ended. */
  let typedSentAt = 0;
  /** With the relay's detector: the spoken activities ended that Gemini has begun no answer to since
   *  (see spokenOwed), and when the last of them, or the last reply, ended. */
  let activitiesOwed = 0;
  let owedSince = 0;
  /** The relay ended the user's activity for a message typed while it was open (see typeText): the
   *  detector's turn goes on, and what is left of it is not sent. */
  let activityCut = false;
  /** Messages typed (and lines to say) that wait, with a wake word, for Gemini's answer to what it
   *  heard before them to be over (see typeText). */
  const waitingTyped: Array<{ go: () => void; line?: { until: number } }> = [];
  /** The text last sent is a line to say (EngineEvents.onResponseStarted's "asked"), not a message. */
  let linePending = false;
  /** The user spoke while messages waited: an answer that comes before them may be to that speech. */
  let spokeWhileWaiting = false;
  let typedWaitTimer: NodeJS.Timeout | undefined;
  /** With Gemini's own detection: ends a turn whose words Gemini has not answered (UNANSWERED_TURN_MS). */
  let unansweredTimer: NodeJS.Timeout | undefined;
  /** The turn open was opened by its words, with no start of speech heard in front of them. */
  let riderByWords = false;
  /** What the reply under way answers (onResponseStarted): a reply that continues from its tools'
   *  results answers the same. */
  let replyAnswers: ReplyAnswers | undefined;
  /** The reply under way is what Gemini makes of a tool's result. */
  let replyContinues = false;
  /** The reply under way is one the session holds until it is done, and judges on every turn whose words come
   *  as it plays (onResponseStarted's `untilDone`). */
  let replyHeldUntilDone = false;
  /** Words that named the assistant came as the reply under way played. */
  let replyNamed = false;
  /** The words of a spoken turn were in when Gemini began answering a typed one: the spoken turn is
   *  complete, and owed an answer of its own. The next reply to begin is that answer, not one to a
   *  turn whose words are still to come: Infinity while the typed turn's reply plays, then until
   *  this time (Date.now()); 0 when none is owed. */
  let spokenAnswerOwedUntil = 0;
  /** That answer was left owed by a reply that may have been it instead (eitherOwed): it is the latest
   *  spoken turn's, not the one before a message's ("earlier", not "spoken"). */
  let owedLatest = false;
  /** The relay cut a reply off for the user, and Gemini has not yet said that it stopped:
   *  what still arrives of that reply is not the start of a new one. */
  let staleReply = false;
  /** The detector went away before Gemini was ready, which had already been told to detect nothing. */
  let lostEarly: string | undefined;
  /** Tool calls awaiting a result: id → function name (the response needs both). */
  const pendingCalls = new Map<string, string>();

  function sendMessage(message: Record<string, unknown>): void {
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
  }

  /** `abandoned`: the turn detector dropped the turn as noise. Otherwise the model has begun to answer,
   *  often before Gemini's transcription of the turn has come: no text then is no transcript yet. */
  function closeRiderTurn(abandoned = false): void {
    if (!riderOpen) return;
    riderOpen = false;
    riderAnswered = false;
    // Any later words open a new rider and set its own wait; a closed rider cannot hold messages forever.
    unansweredWords = false;
    events?.onRiderTranscript(riderText, true, abandoned && !riderText.trim());
    riderText = "";
  }

  /** The words of the answered turn that came while its reply played are all there is of them:
   *  the turn is settled now, not when the next one is. */
  function settleLateWords(): void {
    if (!lateWords) return;
    lateWords = false;
    // None of them came: they may yet, ahead of the next turn's. (Not when a typed turn replaced this
    // one: its late words are discarded, so they cannot run into the next turn's.)
    if (!turns.on && riderOpen && !riderText.trim() && !typedOverAnswering)
      afterAnswerUntil = Date.now() + LATE_WORDS_MS;
    closeRiderTurn();
  }

  /** The turn just opened may begin with the words of the one settled with none (afterAnswerUntil). */
  function openedAfterAnswer(): void {
    if (Date.now() >= afterAnswerUntil) return;
    afterAnswerUntil = 0;
    events?.onTurnAfterAnswer?.();
  }

  /**
   * A typed turn came. A spoken one still being spoken (the relay's detector has it open; without
   * the detector, Gemini has heard it, its words or its speaking over a reply, and has not begun to
   * answer it, the only sign of its end there is) is replaced: the session settled what came of it,
   * and the rest of its words are not reported. One the detector heard end is complete: its words,
   * still on their way, are its own, and the reply that begins next closes it.
   */
  function typedOverTurn(): void {
    const speaking = turns.on ? turns.open && !activityCut : riderOpen && !riderAnswered;
    typedOverWords ||= speaking;
    // With the detector, words that came with no speech heard (the rest of a turn already answered):
    // the session settled them, and what more comes of them is a turn of its own, from before the message.
    if (turns.on && !speaking && riderOpen && riderByWords) {
      riderOpen = false;
      riderAnswered = false;
      riderByWords = false;
      riderText = "";
      lateWords = false;
      return;
    }
    // One Gemini has begun to answer with none of its words in: the session settled it, with none,
    // and its words still to come are taken as a turn of their own, from before the message.
    if (!speaking && riderAnswered && !riderText.trim()) {
      riderOpen = false;
      riderAnswered = false;
      lateWords = false;
      return;
    }
    // Without the detector, one Gemini has begun to answer: the session settles what came of its
    // words now.
    if (!speaking && (turns.on || !riderText.trim())) return;
    // A reply under way when the message is typed answers something before it.
    if (speaking) typedOverAnswering = false;
    riderOpen = false;
    riderAnswered = false;
    riderText = "";
    lateWords = false;
  }

  /** Whether what Gemini transcribes now may be of speech from before the last message typed (typedSpan). */
  function spanOpen(): boolean {
    if (typedSpan === "after" && Date.now() >= typedSpanUntil) typedSpan = "none";
    return typedSpan !== "none";
  }

  /** The turn just opened, with no start of speech in front of it: said to be from before the message
   *  typed last when it may be. */
  function openedWithoutStart(): void {
    if (waitForWords && spanOpen()) events?.onTurnBeforeTyped?.();
    openedAfterAnswer();
  }

  /** Spoken activities Gemini still owes an answer: none once it has had SPOKEN_ANSWER_WAIT_MS of quiet
   *  (no activity open, no reply) since the last of them, or the last reply, ended and begun none. */
  function spokenOwed(): number {
    if (activitiesOwed && !turns.open && Date.now() - owedSince > SPOKEN_ANSWER_WAIT_MS) activitiesOwed = 0;
    return activitiesOwed;
  }

  function spokenEnded(): void {
    activitiesOwed = spokenOwed() + 1;
    owedSince = Date.now();
  }

  /** Gemini may still answer something from before a message typed now: a turn it heard end (or, with
   *  its own detection, whose words were in when the message was typed), an earlier spoken activity,
   *  what it makes of a tool's result, or the spoken turn's answer after a message's. */
  function owesEarlier(): boolean {
    return activityOwed || spokenOwed() > 0 || Date.now() < continuationUntil || Date.now() < spokenAnswerOwedUntil;
  }

  /** Gemini may still owe something from before the speech the user began while messages waited: a
   *  message, what it makes of a tool's result, or a spoken turn's answer after a message's. (With the
   *  relay's detector, an earlier activity is counted in spokenOwed.) */
  function owesBeforeSpeech(): boolean {
    return typedOwed || Date.now() < continuationUntil || Date.now() < spokenAnswerOwedUntil;
  }

  /** Whether any tool result still has its five seconds to produce a continuation. */
  function continuationLeft(): boolean {
    if (continuationsOwed > 0 && Date.now() < continuationUntil) return true;
    continuationsOwed = 0;
    toolAnsweredUntil = continuationUntil = 0;
    return false;
  }

  /** One reply (or content within it) is what Gemini made of one outstanding result. */
  function noteContinuation(): void {
    if (!continuationLeft()) return;
    continuationsOwed -= 1;
    if (continuationLeft()) toolAnsweredUntil = continuationUntil;
  }

  /** With Gemini's own detection: words of a turn are in that Gemini has begun no answer to. It may still be
   *  being spoken (Gemini gives no end of speech): what is sent now could be answered after it, or with it. */
  function turnUnanswered(): boolean {
    return !turns.on && riderOpen && Boolean(riderText.trim()) && !riderAnswered && !lateWords;
  }

  function armUnansweredTimer(): void {
    stopUnansweredTimer();
    unansweredTimer = setTimeout(() => {
      unansweredTimer = undefined;
      if (replying) return;
      closeRiderTurn();
      // Taken to be over unanswered: what waited for its answer goes now, unless something else is owed.
      activityOwed = unansweredWords = false;
      if (waitingTyped.length) {
        if (pendingCalls.size === 0 && Date.now() >= continuationUntil && Date.now() >= spokenAnswerOwedUntil)
          releaseTyped();
        else armTypedWait();
      }
    }, UNANSWERED_TURN_MS);
  }

  function stopUnansweredTimer(): void {
    if (unansweredTimer) clearTimeout(unansweredTimer);
    unansweredTimer = undefined;
  }

  function beginReply(): void {
    if (replying) return;
    replyNamed = false;
    // A message Gemini has said nothing to in its time is not what this answers.
    if (Date.now() - typedSentAt > TYPED_ANSWER_MS) typedPending = typedOwed = linePending = false;
    stopUnansweredTimer();
    unansweredWords = false;
    typedOverAnswering = typedOverWords;
    if (typedWaitTimer) clearTimeout(typedWaitTimer);
    typedWaitTimer = undefined;
    // What this reply answers: the message last sent; what Gemini makes of a tool's result, what the
    // reply that asked for it answered; with a message waiting behind it (see typeText), the spoken
    // turn before that message; or, owed one, the spoken turn whose words were in when the reply to
    // the message began.
    const continuing = !typedPending && continuationLeft() && Date.now() < toolAnsweredUntil;
    // A spoken turn Gemini owes an answer to besides, its words in: what Gemini makes of a tool's result,
    // which may still come, could not be told from that answer, and whichever this is, the other follows.
    const spokenWaiting =
      activityOwed || Date.now() < spokenAnswerOwedUntil || (!turns.on && riderOpen && !lateWords && !riderAnswered);
    const eitherSpoken = !typedPending && spokenWaiting && (continuing || Date.now() < continuationUntil);
    // Speech from before the last message may still be what Gemini answers (typedSpan), as its own detection
    // gives no start of speech to tell: a reply that continues from a tool's result may be that answer instead.
    // Advance an expired span even though every continuation is held now.
    if (!turns.on) spanOpen();
    // Messages wait behind what Gemini still owes from before them (see typeText): this is that. (Lines to
    // say wait too, but the session has no typed turn of theirs to tell their answers apart from: what
    // comes before them answers what it would have without them.)
    const messagesWaiting = waitingTyped.some((entry) => !entry.line);
    const waited = !typedPending && !continuing && messagesWaiting && owesEarlier();
    const owed = !typedPending && !continuing && !waited && Date.now() < spokenAnswerOwedUntil;
    // (What Gemini makes of a tool's result while messages wait answers what came before them.)
    // With two spoken turns ended and neither answered, which of them an answer is for is not known.
    const owedTurns = typedPending || continuing ? 0 : spokenOwed();
    // (With a message sent and not answered either, it may be that message's answer.)
    if (owedTurns && !typedOwed) activitiesOwed -= 1;
    const answers = typedPending
      ? linePending
        ? "asked"
        : "typed"
      : continuing && ((turns.on ? activityOwed : riderOpen && !lateWords) || eitherSpoken)
        ? // The result went to Gemini with the user's turn owed an answer too (with its own detection,
          // one the user has spoken over a reply or begun since): it is this, or that.
          "earlier"
        : continuing
          ? (replyAnswers ?? (messagesWaiting ? "spoken" : undefined))
          : waited && (owedTurns > 1 || (spokeWhileWaiting && owesBeforeSpeech()))
            ? "earlier"
            : waited && spokeWhileWaiting
              ? // Only the speech since the messages is owed: it is its answer (see `earlier` below).
                "earlier"
              : owed && owedLatest
                ? // Left owed by a reply that may have been it (eitherOwed): the latest spoken turn's answer.
                  "earlier"
                : waited || owed
                  ? "spoken"
                  : owedTurns > 1
                    ? "earlier"
                    : undefined;
    // What Gemini makes of a tool's result does not answer the spoken turn owed: that comes after it.
    spokenAnswerOwedUntil = continuing && spokenAnswerOwedUntil > 0 ? Infinity : 0;
    if (!spokenAnswerOwedUntil) owedLatest = false;
    // A reply that may be either ("earlier", with both owed) leaves the other to follow it (set below).
    const eitherOwed = (answers === "earlier" && (continuing || Date.now() < continuationUntil)) || eitherSpoken;
    if (continuing) noteContinuation();
    else continuationLeft();
    // (What Gemini makes of a tool's result answers neither.)
    if (!continuing && typedOwed && activityOwed) typedOwed = false;
    else if (!continuing) activityOwed = typedOwed = false;
    const wordless = !riderText.trim() && !owed;
    // With its own detection, Gemini hears speech the relay knows only by words still to come: an answer
    // owed from before a message, or any continuation of a tool's result, may instead answer speech begun
    // since whose words come as it plays. So may a line's reply. The session holds each until it is done
    // and judges it on every such turn.
    const held = waitForWords && !turns.on && (waited || owed || continuing || answers === "asked");
    replyHeldUntilDone = held;
    // With the relay's detector, an answer that may be to an earlier turn is not this one's for sure:
    // its words may come after it, and are settled when the next turn begins, not when it ends.
    // Nor, without a wake word, is what Gemini makes of a tool's result: the turn that asked had its
    // words, or was settled when that reply ended, and words that come now are of speech since.
    // A reply the session holds until it is done is judged on the words that come as it plays: they
    // are what it answers, and the turn they open is settled when it ends.
    lateWords = wordless && !(turns.on && answers === "earlier") && (turns.on || !continuing || held);
    if (typedPending && riderOpen && riderText.trim()) {
      spokenAnswerOwedUntil = Infinity;
      owedLatest = false;
    }
    typedPending = linePending = false;
    if (!continuing && continuationsOwed === 0) toolAnsweredUntil = 0;
    // A reply begun over a turn that has no words yet leaves that turn to them, to settle when the reply
    // is over: the answer to a turn the detector heard end before the message (its words still to come),
    // and, with its own detection, what Gemini makes of a tool's result after the user talked over the
    // reply that asked for it, which may answer that speech instead. No words yet is no decision yet.
    if (riderOpen && !riderText.trim() && (waited || (continuing && held))) {
      riderAnswered = true;
    } else if (wordless && waitForWords && !continuing && (answers === undefined || answers === "earlier")) {
      // Gemini answers before it has written down what it answers. With a wake word, no words
      // yet is no decision yet: the turn stays open (opened here, quietly, if nothing opened
      // it) and the session holds the reply until the words come.
      if (!riderOpen) {
        riderOpen = true;
        riderText = "";
        events?.onRiderTranscript("", false);
        openedWithoutStart();
      }
      riderAnswered = true;
    } else {
      // The model answering is the only signal that the wearer's turn is over.
      closeRiderTurn();
    }
    if (!turns.on && answers === "typed" && typedSpan === "waiting") typedSpan = "answering";
    else if (!turns.on && continuing && typedSpan === "after") typedSpan = "answering";
    // (A line's reply, which answers no speech, leaves it to the reply after it.)
    else if (!turns.on && spanOpen() && typedSpan === "after" && answers !== "asked") typedSpan = "next";
    replyAnswers = answers;
    replyContinues = continuing;
    replying = true;
    const latestOnly =
      answers === "earlier" && waited && spokeWhileWaiting && owedTurns <= 1 && !owesBeforeSpeech() && !eitherOwed;
    // What Gemini makes of a spoken turn's tool result is held until it is done and labels no turn: said
    // so here all the same, as the session judges such a reply on every spoken turn.
    const untilDone = held ? { untilDone: true } : undefined;
    if (eitherOwed) {
      spokenAnswerOwedUntil = Infinity;
      owedLatest = true;
    }
    events?.onResponseStarted(
      latestOnly
        ? { answers, earlier: 0, ...untilDone }
        : answers === "earlier" && owedTurns > 2
          ? { answers, earlier: owedTurns - 1, ...untilDone }
          : answers
            ? { answers, ...untilDone }
            : untilDone
    );
  }

  /** Sends the messages that waited (see typeText). */
  function releaseTyped(): void {
    if (typedWaitTimer) clearTimeout(typedWaitTimer);
    typedWaitTimer = undefined;
    activityOwed = false;
    if (waitingTyped.length <= 1) spokeWhileWaiting = false;
    // With its own detection, talk over a reply that brought no words in that time, and no answer, is over
    // (a noise): it is settled before what waited goes, not taken for speech since.
    if (!turns.on && riderOpen && !riderText.trim() && !riderAnswered) closeRiderTurn();
    while (waitingTyped.length) {
      const next = waitingTyped.shift()!;
      // A line out of date by now is not said.
      if (next.line && Date.now() >= next.line.until) {
        log.debug("a line waited past its time and is not said");
        continue;
      }
      next.go();
      // One at a time: the next waits for this one's answer, as for anything else before it.
      if (typedPending) {
        armTypedWait();
        return;
      }
    }
  }

  /** The messages waiting go once Gemini's answer has had time to begin and has not, or what it
   *  makes of a tool's result has not begun in its time. An answer under way is waited for. */
  function armTypedWait(): void {
    if (typedWaitTimer) clearTimeout(typedWaitTimer);
    typedWaitTimer = undefined;
    // typedOverTurn closes the rider it replaces. Its words still have their unanswered deadline even
    // though no open rider remains to end or answer them.
    if (waitingTyped.length && unansweredWords && !riderOpen && !unansweredTimer) armUnansweredTimer();
    if (!waitingTyped.length || replying) return;
    const wordlessWait =
      !turns.on && riderOpen && !riderAnswered && !riderText.trim()
        ? Math.max(0, SPOKEN_ANSWER_WAIT_MS - (Date.now() - riderOpenedAt))
        : SPOKEN_ANSWER_WAIT_MS;
    const wait = Math.max(wordlessWait, continuationUntil - Date.now(), spokenAnswerOwedUntil - Date.now());
    typedWaitTimer = setTimeout(() => {
      typedWaitTimer = undefined;
      // Not into speech the detector has open: its end sets the wait again. Nor while a call is out: what
      // Gemini makes of its result, sent after the message, could not be told from the message's answer.
      // (The result sets the wait again.) Nor, with its own detection, while words of a turn are in that
      // Gemini has not answered: the user may still be speaking, and Gemini would answer that first. Its
      // answer, or the turn taken to be over unanswered (UNANSWERED_TURN_MS), sets the wait again.
      if (
        !replying &&
        !(turns.on && turns.open && !activityCut) &&
        pendingCalls.size === 0 &&
        !turnUnanswered() &&
        !unansweredWords
      )
        releaseTyped();
    }, wait);
  }

  /**
   * A message typed (`typed`), or a line for Gemini to say. With a wake word, Gemini must not take
   * it together with speech it had before it, as the session judges that speech and the message
   * apart: a spoken activity still open is ended first, and the message waits while Gemini still has
   * something before it to answer (speech it was sent the end of, a turn whose words it has, a reply
   * under way, what it makes of a tool's result). The reply that begins meanwhile answers that, and
   * the next one after the message the message.
   */
  function typeText(send: () => void, typed: boolean, expiresAt?: number): void {
    // (Words that came while a reply played are of what that reply answers: nothing more is owed. Speech
    // that came over a reply is, its words in or not.)
    if (waitForWords && !turns.on && riderOpen && !riderAnswered && !lateWords) {
      activityOwed = true;
      unansweredWords ||= Boolean(riderText.trim());
    }
    if (typed) {
      typedOverTurn();
      if (waitForWords && turns.on && turns.open && !activityCut) {
        sendMessage({ realtimeInput: { activityEnd: {} } });
        activityCut = true;
        activityOwed = true;
        spokenEnded();
      }
      if (waitForWords) typedSpan = "waiting";
    }
    // Sent after others that waited, it is the message last sent: what Gemini transcribes until its
    // answer may still be of speech before it.
    const go = (): void => {
      if (typed && waitForWords) typedSpan = "waiting";
      send();
    };
    // A line does not end the speech under way, as a message does: it waits for it.
    const speechOpen = !typed && turns.on && turns.open && !activityCut;
    if (
      waitForWords &&
      (waitingTyped.length > 0 ||
        replying ||
        typedPending ||
        typedOwed ||
        owesEarlier() ||
        pendingCalls.size > 0 ||
        speechOpen)
    ) {
      waitingTyped.push(
        typed ? { go } : { go, line: { until: Math.min(expiresAt ?? Infinity, Date.now() + LINE_WAIT_MS) } }
      );
      armTypedWait();
      return;
    }
    go();
  }

  let secrets: string[] = [];
  const redact = (text: string) => redactGeminiSecrets(text, secrets);

  function sendMicrophone(pcm: Buffer): void {
    if (activityCut) return;
    sendMessage({
      realtimeInput: { audio: { data: pcm.toString("base64"), mimeType: `audio/pcm;rate=${CLIENT_INPUT_RATE}` } }
    });
  }

  /** The detector is gone. Gemini was told at setup to detect nothing itself, and that cannot be
   *  changed on a connection: a new one is made, with whichever detector is there then. */
  function loseDetector(reason: string): void {
    if (closedByRelay || !ready) return;
    ready = false;
    closedByRelay = true;
    try {
      socket?.close();
    } catch {
      /* already gone */
    }
    socket = undefined;
    events?.onClosed(`the turn detector went away (${reason})`);
  }

  /**
   * Something typed, or a line to say. With Gemini detecting nothing itself, text counts as the
   * user's activity only between the marks the relay sends: inside a spoken turn that is open it
   * goes along with it, and on its own it is a turn of one message.
   */
  function sendTyped(text: string, before?: Record<string, unknown>, line = false): void {
    typedPending = true;
    linePending = line;
    typedOwed = true;
    typedSentAt = Date.now();
    const alone = turns.on && (waitForWords || !turns.open);
    if (alone) sendMessage({ realtimeInput: { activityStart: {} } });
    if (before) sendMessage(before);
    sendMessage({ realtimeInput: { text } });
    if (alone) sendMessage({ realtimeInput: { activityEnd: {} } });
    if (line) events?.onLineSent?.();
  }

  const turns = turnTaking(log, {
    forward: sendMicrophone,
    onStart() {
      if (!ready) return;
      // A message, or a line, still waiting goes after this speech's answer: sent now, before the speech,
      // its answer could not be told from the speech's (Gemini may answer the two in one reply).
      if (waitingTyped.length) spokeWhileWaiting = true;
      activityCut = false;
      sendMessage({ realtimeInput: { activityStart: {} } });
      settleLateWords();
      // What Gemini's own `interrupted` does when it detects the speech itself.
      events?.onSpeechStarted();
      riderOpen = true;
      riderOpenedAt = Date.now();
      riderByWords = false;
      riderText = "";
      typedPending = linePending = false;
      // An activity's start stops what Gemini was about to say, what it makes of a tool's result too.
      toolAnsweredUntil = continuationUntil = 0;
      continuationsOwed = 0;
      typedOverWords = false;
      spokenAnswerOwedUntil = 0;
      if (replying) {
        replying = false;
        staleReply = true;
        events?.onResponseDone({ cancelled: true });
      }
    },
    onEnd() {
      if (!ready) return;
      // A turn the relay ended for a message (see typeText) was over for Gemini then.
      if (activityCut) {
        activityCut = false;
        return;
      }
      events?.onSpeechEnded?.();
      sendMessage({ realtimeInput: { activityEnd: {} } });
      if (typedOwed) typedSentAt = Date.now();
      activityOwed = true;
      spokenEnded();
      armTypedWait();
      // Whatever comes now answers this turn.
      staleReply = false;
    },
    onAbandon() {
      if (!ready) return;
      if (activityCut) {
        activityCut = false;
        return;
      }
      // Gemini cannot be told to forget what it was sent: the activity is ended, and what
      // it makes of a noise is its own. For the session, the turn is over with nothing said.
      sendMessage({ realtimeInput: { activityEnd: {} } });
      if (typedOwed) typedSentAt = Date.now();
      activityOwed = true;
      spokenEnded();
      armTypedWait();
      staleReply = false;
      closeRiderTurn(true);
    },
    onLost(reason) {
      // Not ready yet: Gemini is connecting, told to detect nothing. It is let go the moment
      // it is ready, rather than left to hear a user it will never answer.
      if (!closedByRelay && !ready) lostEarly = reason;
      loseDetector(reason);
    }
  });

  function handle(message: ServerMessage): void {
    if (message.goAway) log.info("gemini live session ending soon", { timeLeft: message.goAway.timeLeft });
    if (message.error?.message) events?.onError(redact(message.error.message));
    for (const call of message.toolCall?.functionCalls ?? []) {
      if (!call.id || !call.name) continue;
      // A call of the reply the user has just spoken over: Gemini takes it back itself, and
      // running it would open a reply in the middle of the user's turn.
      if (staleReply) {
        log.debug("tool call of an interrupted reply ignored", { name: call.name });
        continue;
      }
      // The model asking for a tool is it answering: the wearer's turn is
      // over, and the reply starts here. Gemini can send a tool call before
      // any content, and the session only runs tools inside a reply it has
      // already judged (wake word, barge-in).
      beginReply();
      toolAnsweredUntil = 0;
      pendingCalls.set(call.id, call.name);
      if (events?.onToolCall) events.onToolCall({ callId: call.id, name: call.name, arguments: call.args ?? {} });
      else sendToolResponse(call.id, JSON.stringify({ error: "tools are not available" }));
    }
    for (const id of message.toolCallCancellation?.ids ?? []) pendingCalls.delete(id);
    if (message.toolCallCancellation?.ids?.length) events?.onToolCallsCancelled?.(message.toolCallCancellation.ids);
    if (message.toolCallCancellation && waitingTyped.length && !replying) armTypedWait();
    const content = message.serverContent;
    if (!content) return;

    if (content.interrupted) {
      // The relay's detector already opened this turn and ended the reply: Gemini confirms it.
      if (turns.on) staleReply = false;
      else {
        // Speech over a reply: messages still waiting go after its answer (sent now, their answers could
        // not be told from its); one sent and not answered yet is owed an answer as well as it.
        if (waitingTyped.length) spokeWhileWaiting = true;
        if (typedOwed || waitingTyped.length) activityOwed = true;
        typedSpan = "none";
        typedOverWords = false;
        settleLateWords();
        // The wearer spoke over the reply.
        events?.onSpeechStarted();
        openedAfterAnswer();
        riderOpen = true;
        riderOpenedAt = Date.now();
        riderText = "";
        typedPending = linePending = false;
        toolAnsweredUntil = 0;
        spokenAnswerOwedUntil = 0;
        // Talk that brings no words and no answer in its time (wind on a helmet) is over, as words are.
        armUnansweredTimer();
      }
      if (replying) {
        replying = false;
        events?.onResponseDone({ cancelled: true });
      }
      // What waits goes once the speech's answer has had its time to begin and has not: speech with no
      // words and no answer (wind on a helmet) leaves nothing else to set the wait.
      if (waitingTyped.length) armTypedWait();
    }
    const heard = content.inputTranscription?.text;
    // Gemini's own detection gives no start of speech. A fresh address to the assistant while an earlier
    // turn's late words are open is a new turn, not more of that turn: do not run its command again on
    // the combined transcript. (The relay's detector says when speech starts, and opens the turn itself.)
    if (heard && waitForWords && !turns.on && riderOpen && riderText.trim() && containsWakePhrase(heard)) {
      closeRiderTurn();
      // Over a reply the speech is told of at once; with none playing, the words below open the turn
      // themselves (one start of speech, not two: an empty turn in between would be decided on no words).
      if (replying) events?.onSpeechStarted({ byWords: true });
    }
    if (heard && typedOverWords) {
      log.debug("words of a turn a typed one replaced not reported");
      // They may instead be new speech, whose answer this unlabelled spoken/earlier reply is. Do not let
      // that reply through with the speech undecided; a typed message's or line's own answer is not its.
      if (waitForWords && replying && replyAnswers !== "typed" && replyAnswers !== "asked") {
        events?.onSpeechStarted({ byWords: true });
        events?.onTurnBeforeTyped?.();
        events?.onRiderTranscript("", false);
      }
    } else if (heard) {
      const opened = !riderOpen;
      if (opened) {
        riderOpen = true;
        riderOpenedAt = Date.now();
        riderByWords = true;
        riderText = "";
        // (With the relay's detector, words with no activity open are the rest of the one that ended.)
        if (!replying && !turns.on) events?.onSpeechStarted({ byWords: true });
        // Words that open a turn while a reply plays, with no speech over it, are the rest of what
        // the reply answers: they are settled when it ends, not left open for the next turn. (Not while
        // it is what Gemini makes of a tool's result and no wake word holds the reply: without one, the
        // turn that asked had its words, and these are of speech since, which Gemini still owes its answer.)
        else if (turns.on || !replyContinues || replyHeldUntilDone) lateWords = true;
        // While a message's answer plays, they may be of speech before the message instead, whose
        // answer Gemini gives after the message's (see typedSpan).
        if (replying && !turns.on && (replyAnswers === "typed" || replyAnswers === "asked")) {
          spokenAnswerOwedUntil = Infinity;
          owedLatest = false;
        }
      }
      // The user is speaking: what Gemini makes of a tool's result is no longer what comes next. A
      // typed turn it has not begun to answer still is: Gemini answers it first, and then this one.
      if (!replying) toolAnsweredUntil = 0;
      riderText += heard;
      if (replying && containsWakePhrase(heard)) replyNamed = true;
      events?.onRiderTranscript(riderText, false);
      if (opened) openedWithoutStart();
      if (opened && waitingTyped.length) spokeWhileWaiting = true;
      if (!turns.on && !replying) armUnansweredTimer();
    }
    // Words still coming: what they are of is not over, and a message waiting for its answer waits on.
    if (heard && !replying && waitingTyped.length) armTypedWait();
    for (const part of content.modelTurn?.parts ?? []) {
      if (part.inlineData?.data && !staleReply) {
        const alreadyReplying = replying;
        beginReply();
        // Gemini goes on after a call in the same reply: that is what it makes of one result.
        if (alreadyReplying && Date.now() < toolAnsweredUntil) noteContinuation();
        events?.onAgentAudio(Buffer.from(part.inlineData.data, "base64"));
      }
    }
    const spoken = content.outputTranscription?.text;
    if (spoken && !staleReply) {
      const alreadyReplying = replying;
      beginReply();
      if (alreadyReplying && Date.now() < toolAnsweredUntil) noteContinuation();
      events?.onAgentText(spoken);
    }
    if (content.turnComplete) staleReply = false;
    // The end of the reply to the typed turn (one begun before it was typed leaves typedPending set).
    if (content.turnComplete && !turns.on && (typedOverAnswering || !typedPending)) {
      typedOverWords = false;
      typedOverAnswering = false;
    }
    // A continuation of the message's tool results ends the span only once the words that came as it
    // played have named the assistant: they are a turn of their own, and what follows them is speech
    // since. Until then, speech from before the message may still be waiting for its words.
    if (content.turnComplete && !turns.on && typedSpan === "answering" && replyContinues && replyNamed) {
      typedSpan = "none";
    } else if (content.turnComplete && !turns.on && typedSpan === "answering") {
      typedSpan = "after";
      typedSpanUntil = Date.now() + TOOL_CONTINUATION_MS;
    } else if (content.turnComplete && !turns.on && typedSpan === "next" && replyAnswers !== "asked")
      typedSpan = "none";
    // Gemini transcribes what it heard before it has finished answering it.
    if (content.turnComplete) settleLateWords();
    if (content.turnComplete && replying) {
      replying = false;
      owedSince = Date.now();
      if (turnUnanswered()) armUnansweredTimer();
      // The spoken turn's answer comes next, if it comes at all, like a tool's continuation does.
      if (spokenAnswerOwedUntil === Infinity) spokenAnswerOwedUntil = Date.now() + TOOL_CONTINUATION_MS;
      events?.onResponseDone({ cancelled: false });
    }
    // What the messages waiting were behind is answered: they go, once what Gemini makes of a tool's
    // result has come too. (An end with no answer begun before it is not that answer's.)
    if (content.turnComplete && waitingTyped.length) {
      if (typedOwed || owesEarlier() || pendingCalls.size > 0 || turnUnanswered()) armTypedWait();
      else releaseTyped();
    }
  }

  function sendToolResponse(callId: string, output: string): void {
    const name = pendingCalls.get(callId);
    if (!name) return;
    pendingCalls.delete(callId);
    continuationsOwed += 1;
    toolAnsweredUntil = continuationUntil = Math.max(continuationUntil, Date.now() + TOOL_CONTINUATION_MS);
    if (waitingTyped.length) armTypedWait();
    sendMessage({ toolResponse: { functionResponses: [{ id: callId, name, response: functionResponse(output) }] } });
  }

  function setup(config: EngineConfig, relayTakesTurns: boolean): Record<string, unknown> {
    const model = env("GEMINI_LIVE_MODEL") ?? "gemini-3.8-live";
    const voice =
      voiceOverride ??
      (config.voiceGender === "male"
        ? (env("GEMINI_VOICE_MALE") ?? "Puck")
        : (env("GEMINI_VOICE", "GEMINI_VOICE_FEMALE") ?? "Aoede"));
    // The relay's detector in charge: Gemini detects nothing, and its settings for that do not apply.
    const realtimeInput = relayTakesTurns
      ? { automaticActivityDetection: { disabled: true } }
      : geminiRealtimeInput().config;
    return {
      setup: {
        model: model.startsWith("models/") ? model : `models/${model}`,
        generationConfig: {
          responseModalities: ["AUDIO"],
          speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } }
        },
        systemInstruction: { parts: [{ text: config.instructions }] },
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        ...(realtimeInput ? { realtimeInputConfig: realtimeInput } : {}),
        ...(config.tools.length
          ? {
              tools: [
                {
                  functionDeclarations: config.tools.map((tool) => ({
                    name: tool.name,
                    description: tool.description,
                    parameters: geminiSchema(tool.parameters)
                  }))
                }
              ]
            }
          : {})
      }
    };
  }

  function openUpstream(config: EngineConfig, apiKey: string, base: string, relayTakesTurns: boolean): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const fail = (error: Error) => {
        if (!settled) {
          settled = true;
          reject(error);
        }
      };
      let upstream: WebSocket;
      try {
        upstream = createSocket(`${base}?key=${encodeURIComponent(apiKey)}`);
      } catch (error) {
        // ws rejects a malformed URL by quoting it, key included.
        fail(new Error(`Gemini Live: ${redact(error instanceof Error ? error.message : String(error))}`));
        return;
      }
      socket = upstream;
      upstream.on("open", () => sendMessage(setup(config, relayTakesTurns)));
      // Gemini sends JSON in binary frames as well as text frames.
      upstream.on("message", (raw) => {
        // A socket the relay has closed still delivers what was on its way, and the session
        // that was told the connection is gone would take it for the start of a new reply.
        if (upstream !== socket) return;
        let message: ServerMessage;
        try {
          message = JSON.parse(rawToString(raw)) as ServerMessage;
        } catch {
          return;
        }
        if (message.setupComplete !== undefined && !settled) {
          ready = true;
          settled = true;
          resolve();
          if (lostEarly !== undefined) {
            const reason = lostEarly;
            lostEarly = undefined;
            // After the session has taken this connection for ready: it then asks for another.
            setImmediate(() => loseDetector(reason));
          }
          return;
        }
        handle(message);
      });
      upstream.on("unexpected-response", (_request, response) => {
        const hint = response.statusCode === 401 || response.statusCode === 403 ? " — check the API key" : "";
        fail(new Error(`Gemini Live: HTTP ${response.statusCode}${hint}`));
      });
      upstream.on("error", (error) => {
        const message = redact(error.message);
        log.warn("gemini live socket error", { message });
        fail(new Error(`Gemini Live: ${message}`));
      });
      upstream.on("close", (code, reason) => {
        // A rejected setup (bad model, bad key) arrives as a close with the reason.
        // Redacted before trimming, so a cut cannot leave part of the key behind.
        const text = reason.length ? ` ${redact(reason.toString("utf8")).slice(0, 160)}` : "";
        const detail = `closed (${code}${text})`;
        fail(new Error(`Gemini Live: ${detail}`));
        if (closedByRelay) return;
        const wasReady = ready;
        ready = false;
        if (typedWaitTimer) clearTimeout(typedWaitTimer);
        typedWaitTimer = undefined;
        stopUnansweredTimer();
        waitingTyped.length = 0;
        // The detector listened for this connection alone: its place on the speech server is given back now,
        // not when the session gets round to closing an engine that is already gone.
        turns.close();
        if (wasReady) events?.onClosed(detail);
      });
    });
  }

  return {
    responseMode: "auto",
    dropsReplacedWords: true,
    labelsLines: true,
    connect(config, engineEvents) {
      events = engineEvents;
      waitForWords = config.wakeWord === true;
      const apiKey = apiKeyOverride ?? env("GEMINI_API_KEY", "GOOGLE_API_KEY");
      if (!apiKey) return Promise.reject(new Error("Gemini Live: API key is not configured on the relay"));
      secrets = [apiKey];
      const base = env("GEMINI_LIVE_URL") ?? DEFAULT_URL;
      if (!turns.wanted) return openUpstream(config, apiKey, base, false);
      // The detector first: what Gemini is told at setup depends on whether it is there.
      return turns.connect(config.languages).then((relayTakesTurns) => {
        if (closedByRelay) throw new Error("Gemini Live: closed before it connected");
        return openUpstream(config, apiKey, base, relayTakesTurns);
      });
    },
    sendAudio(pcm) {
      if (ready) turns.audio(pcm);
    },
    endInput() {
      if (ready) turns.endInput();
    },
    respond() {
      /* Gemini answers on its own. */
    },
    cancel() {
      /* No cancel message exists; the relay stops forwarding the reply instead. */
    },
    say(text, options) {
      if (!ready) return;
      if (options?.expiresAt !== undefined && Date.now() >= options.expiresAt) return;
      typeText(
        () =>
          sendTyped(
            `Say exactly the following line and nothing else, in the language it is written in: ${text}`,
            undefined,
            true
          ),
        false,
        options?.expiresAt
      );
    },
    sendToolResult(callId, output) {
      if (ready) sendToolResponse(callId, output);
    },
    sendText(text) {
      if (!ready) return;
      typeText(() => sendTyped(text), true);
    },
    sendVideoFrame(image) {
      // Gemini Live takes video itself, a frame a second: it sees each one as it comes. A client's
      // "every second" is a few milliseconds early as often as late, and those frames are not too many.
      const at = Date.now();
      if (!ready || !image || at - lastVideoAt < MIN_GEMINI_FRAME_GAP_MS) return;
      lastVideoAt = at;
      sendMessage({ realtimeInput: { video: { data: image.data, mimeType: image.mimeType } } });
    },
    sendImage(image, text) {
      if (!ready) return;
      // Gemini Live takes pictures as video frames, at most one a second.
      const picture = { realtimeInput: { video: { data: image.data, mimeType: image.mimeType } } };
      if (!text) {
        sendMessage(picture);
        return;
      }
      // The picture inside the turn its words make.
      typeText(() => sendTyped(text, picture), true);
    },
    close() {
      closedByRelay = true;
      ready = false;
      if (typedWaitTimer) clearTimeout(typedWaitTimer);
      typedWaitTimer = undefined;
      stopUnansweredTimer();
      waitingTyped.length = 0;
      turns.close();
      try {
        socket?.close();
      } catch {
        /* already gone */
      }
      socket = undefined;
    }
  };
}
