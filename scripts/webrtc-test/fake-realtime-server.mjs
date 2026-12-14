// A stand-in for a voice backend that speaks the OpenAI Realtime protocol (the relay's local-realtime backend), for
// scripts/webrtc-test/relays.sh: every reply the relay asks for is one second of a 440 Hz tone, and once a second of loud
// microphone audio has come in it says it heard the user, so both directions can be checked end to end without
// credentials or models.
//
//   node scripts/webrtc-test/fake-realtime-server.mjs <port> [turns]
//
// With `turns` it also takes spoken turns, as a real backend does (browser-tests/webrtc.spec.ts): loud audio after quiet
// is the user starting to speak, 600 ms of quiet ends the turn, and the answer is five seconds of the tone, long enough
// to be spoken over.

import { WebSocketServer } from "ws";

const port = Number(process.argv[2] ?? 18792);
const takesTurns = process.argv[3] === "turns";
const RATE = 24_000;

/** One second of 440 Hz, PCM16 mono at 24 kHz, in base64 pieces of 100 ms. */
const pieces = [];
for (let piece = 0; piece < 10; piece += 1) {
  const pcm = Buffer.alloc((RATE / 10) * 2);
  for (let index = 0; index < RATE / 10; index += 1) {
    const t = (piece * (RATE / 10) + index) / RATE;
    pcm.writeInt16LE(Math.round(8_000 * Math.sin(2 * Math.PI * 440 * t)), index * 2);
  }
  pieces.push(pcm.toString("base64"));
}

const server = new WebSocketServer({ host: "127.0.0.1", port });
server.on("connection", (socket) => {
  const send = (event) => socket.send(JSON.stringify(event));
  send({ type: "session.created", session: {} });
  let replies = 0;
  let loudBytes = 0;
  let heard = false;
  let turns = 0;
  let speaking = false;
  let quietBytes = 0;

  const reply = (seconds) => {
    replies += 1;
    const id = `resp_${replies}`;
    send({ type: "response.created", response: { id } });
    for (let second = 0; second < seconds; second += 1) {
      for (const delta of pieces) send({ type: "response.output_audio.delta", response_id: id, delta });
    }
    send({ type: "response.output_audio_transcript.delta", response_id: id, delta: "A tone." });
    send({ type: "response.done", response: { id, status: "completed", output: [] } });
  };

  const takeTurns = (loud, bytes) => {
    if (loud) {
      quietBytes = 0;
      if (speaking) return;
      speaking = true;
      turns += 1;
      send({ type: "input_audio_buffer.speech_started", item_id: `item_${turns}` });
      return;
    }
    quietBytes += bytes;
    if (!speaking || quietBytes < RATE * 2 * 0.6) return;
    speaking = false;
    const item = { item_id: `item_${turns}`, content_index: 0 };
    send({ type: "input_audio_buffer.speech_stopped", item_id: item.item_id });
    send({
      type: "conversation.item.input_audio_transcription.completed",
      ...item,
      transcript: `spoken turn ${turns}`
    });
    reply(5);
  };

  socket.on("message", (data) => {
    let event;
    try {
      event = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (event.type === "session.update") send({ type: "session.updated", session: {} });
    if (event.type === "input_audio_buffer.append" && (takesTurns || !heard)) {
      const pcm = Buffer.from(event.audio ?? "", "base64");
      let loud = false;
      for (let index = 0; index + 1 < pcm.length; index += 2) if (Math.abs(pcm.readInt16LE(index)) > 1_000) loud = true;
      if (takesTurns) return takeTurns(loud, pcm.length);
      if (loud) loudBytes += pcm.length;
      if (loudBytes >= RATE * 2) {
        heard = true;
        const item = { item_id: "item_mic", content_index: 0 };
        send({
          type: "conversation.item.input_audio_transcription.completed",
          ...item,
          transcript: "microphone heard"
        });
      }
    }
    if (event.type === "response.create") reply(1);
  });
});
server.on("listening", () => console.log(`fake realtime server on ${port}`));
