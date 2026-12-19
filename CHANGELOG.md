# Changelog

## Unreleased

- **Chat looks and works the same on the website and the phones.** The website's chat was a caption log (orange text,
  times to the second, a card that grew with every message and pushed the Visor about); it now shows what the iOS and
  Android apps show: your words in a bubble on the right, Max's on the left, the name and the time under each, in a
  card of one steady height. In all three apps:
  - A line names the day ("Yesterday", "Dec 17") where the kept history crosses one.
  - A round arrow brings you back to the newest message once you have scrolled up.
  - An empty chat offers a few questions to begin with, one tap each.
  - What you have typed is still there after you close Chat and open it again (it was lost on the phones), and a
    count appears as a message nears the 2000-character limit (the phones cut it without a word).
  - A copy button under each reply puts the whole reply on the clipboard, and shows a tick when it has.
  - The website also gets "Show earlier messages" (it kept 200 and showed 60), and links now end where the sentence
    does, in Chinese text and after a closing bracket.
  - On Android a flagged turn is labelled in the app's language (it showed the stored Chinese reason), a message on
    its way is the faint one (it was the failed one), and the list no longer has one fixed height on every screen.
  - The speaker that reads a reply aloud is where it was on iOS and the web, under the reply, and Android now has it
    there too.
- **An answer can be stopped, and is no longer taken for finished while it is still being written.** While Max
  answers in Chat, the send button becomes a stop button on the website and in both phone apps: Max writes no more,
  what it had written stays, and the next message can go out at once. For this the relay takes a new event,
  `reply.stop`, and says so with `capabilities.replyStop` (see [the protocol](docs/protocol.md#replystop)); against
  an older relay the button is not shown. The relay also marks every piece of a reply but the last as
  `"final": false`. It used to leave the mark out, and the apps read a piece without it as the whole reply: the
  speaker and copy buttons appeared under the first words, and the website took the next message while the last was
  still being answered. A reply cut short (stopped, or typed or spoken over) now ends with its words as shown,
  marked final, so no caption is left waiting for more.
- **The README on GitHub shows the product.** A new "See it" section has the iPhone and Android apps, the design
  templates, the widget in the example shop, the web app and the Studio, in the English and the Chinese README; the
  phone and Studio pictures open their recordings. The iOS and Android READMEs and the Chat guide show the phone apps
  too, and the English README now links to the Chinese one.
- **The phone recordings on the homepage show Chat as it is now.** The iPhone and Android recordings of the guided demo
  ride, in both languages, were made again with the current apps, so they show the copy button under each reply and
  the hummingbird on the send button. For this the iOS recording aid (`--debug-demo-ride`, Debug builds only) now
  declines the "Confirm destination" card by itself; it used to need a tap.
- **Chat is easy to find.** The homepage has its own "Chat" section (linked from the footer) that plays a scripted
  conversation in the app's own Chat card, beside what Chat does: the same on the web, iPhone and Android, an answer
  that can be stopped, replies you can hear or copy, one language, and what happens when the network drops. The
  write-up is [docs/chat.md](docs/chat.md).
- **A network that comes and goes no longer looks like a broken Chat on the phones.** When the server could not be
  reached as the app opened, Chat said "This relay has no text chat", the speaker under each reply was gone, and
  neither came back until the app was restarted. The iOS and Android apps now say "Can't reach the server. Trying
  again…", keep asking (after 2, 5, 10 and 20 seconds, then every 30) and turn Chat back on when the server answers.
  They also remember what the server offered the last time it answered, so Chat and the speaker are there at once
  the next time the app opens. On iOS a chat connection that cannot be made is given up on after 15 seconds (it
  took a minute), and reading a reply aloud no longer fails after the "trust self-signed certificates" setting has
  replaced the app's connection.
- **The website starts in your browser's language.** It opened in Chinese for everyone who had not used the language
  switch, so Max answered an English-speaking visitor in Chinese, in voice and in Chat. It now does what the phone
  apps do with the system language: Chinese for a Chinese browser, English for any other, until you choose one in
  Settings. The language chosen is the only one Max answers in, whatever language you speak or type.
- **Updates over the air are easy to find.** The homepage has its own "Updates over the air" section (linked from the
  footer) with an animated diagram of how the Android app, the helmet board and the iPhone app get new builds. The
  same diagram is on the architecture page, in the README and in its own section of
  [the architecture doc](docs/architecture.md#app-updates-over-the-air).
- **Chat replies are read aloud in Max's own voice.** The speaker button on a reply (web, iOS and Android) now plays it
  in the voice Max talks with in hands-free, made by the relay (`POST /auth/speech`), instead of the phone's or
  browser's own voice. On Android the old button said nothing at all. Where the relay cannot make that voice,
  `/health` says so (`readAloud`) and the app tells you, never using another voice. A reply heard once plays again at
  once.
- **Android says its navigation prompts, hazard warnings and crash lines again.** Since Android 11 an app sees only
  what it declares, and the app did not declare the phone's speech engine, so those lines were silent on phones such as
  a OnePlus.
- **Max's hummingbird sends your chat messages**, in place of the paper plane, in all three apps.
- **The website's chat waits for hands-free to end, as the apps do.** It could be used while a voice conversation was
  running, which the apps never allow.
- **Type to Max when you cannot talk.** With hands-free off, a message typed in Chat (web, iOS and Android) opens a
  silent text chat: no microphone, written replies, and a speaker button on each one to hear it. It works whatever the
  voice backend is, because a chat model answers, and it uses no voice minutes. The chat history is kept on the device.
  - Ask for the weather in any city, or where you are. The apps send a position for that only where location is allowed
    already, and typing never asks for it. Turn location on during a chat, and the next message finds you.
  - Max answers in the language chosen in Settings or set by the system, whatever language you type. Changing it starts
    a new conversation.
  - Typing is locked while the phone knows it is moving at 5 km/h or more, and navigation still needs hands-free.
  - For your own clients: `session.start.modality: "text"` and `textChat` in `GET /health` (see
    [the protocol](docs/protocol.md#text-chats)); `TEXT_LLM_*` picks the model and `TEXT_CHAT=off` turns it off.
- **The scripted demo speaks English too.** An app set to English now gets the demo ride, its hazard warnings and its
  status lines in English, and the homepage shows the phone apps in the language of the page. Simulated hazard warnings
  are also written in the session's language with the live voice backends.
- **The apps update over the air.** The relay hosts the newest builds, and each app checks what it downloads before
  using it, so nobody has to carry packages around. See [app updates](docs/updates.md).
  - Android shows a new version and its notes under Settings → App updates. It accepts only a newer build signed with the
    same key, installs after a tap and Android's own confirmation, and never during a hands-free conversation.
  - The RDK helmet board takes releases signed by the maintainer, switches only when the helmet is idle, and goes back
    to the previous release if the new one does not work.
  - iPhone updates go through TestFlight, as Apple requires; the app says when there is a newer build. This needs an
    Apple Developer account.
  - `npm run publish:updates` publishes a build from the maintainer's Mac.
- **Max remembers what you tell it about yourself.** Say "我叫小明", "my name is Bob", "我家在浦东" or "I work at 5 Oak
  Ave", and Max keeps it in a profile for your next conversation, and calls you by your name now and then. It
  also answers "what do you know about me" from the profile. "忘掉我的名字", "forget my home address", "forget what I
  just said" and "forget everything about me" remove it. The relay reads clear statements in Chinese and English at
  once, and saves nothing it is not sure of: not a question, a negation, the past, a guess, or anything about someone
  else.
  - `GET /auth/memory` lists what Max knows, with the user's own words, and `DELETE /auth/memory/items/:id` forgets one
    item. The same for your users under `/v1/users/:userId/memory`. What an earlier version kept as "remember …"
    facts is now part of the profile.
  - The web app's profile menu has "What Max knows about you": name, places, people, preferences and other things you
    told Max, each with your own words, a "learned" mark for what Max picked up from a conversation, and a button to
    forget that one item.
  - `conversation.learnAboutUsers` (on by default) is for the model step that picks out more after a conversation.
    Where memory is on and a chat model is set (`ANALYSIS_LLM_*`, or a chat model for the conversation), each
    conversation of a remembered user is now sent to that model when it ends. Set it to `false` to keep them from it.
    Clear statements work without it.
  - `npm run eval` measures it: `evals/user-memory.jsonl` has 140 short conversations, each with what Max must know
    afterwards, what forgetting must remove, and where "带我回家" or "take me to the gym" must lead. Writing it found
    four misses, now fixed: "其实你叫我阿杰就好" kept the old name, "别忘了我的名字" was saved as a note, "forget what I
    just said" did not forget a note, and "take me to the gym" did not find the gym the user had saved.
- **WebRTC is a full second connection, and the web app has it.** Settings → Connection → Voice connection chooses
  `WebSocket` (still the default) or `WebRTC` in the web, iOS and Android apps alike, and shows which one the session
  uses. The web app had only the WebSocket; in the phone apps it was a switch marked beta. Where WebRTC cannot be used,
  the session goes on over the WebSocket. `GET /health` says whether the relay offers it (`webrtc`).
  - Spoken turns and interrupting over WebRTC are now tested in Chromium and Firefox on every change, and were in WebKit
    on a Mac. It was also
    tried with up to 10 % of packets lost and through a TURN server; see [what was tested](docs/webrtc.md#what-was-tested).
  - The SDK's `interrupt()` now silences the whole reply over WebRTC. Where the model was still sending it, the rest
    was played.
- **Talk to Max on the homepage.** With `PUBLIC_DEMO=on`, a visitor can have a real conversation without an account: 60
  seconds each a day, within a daily limit for everyone (`PUBLIC_DEMO_SECONDS`, `PUBLIC_DEMO_DAILY_MINUTES`,
  `PUBLIC_DEMO_CONCURRENT`). The relay enforces every limit and keeps no recording or transcript. The assistant is told that
  it does not know where the visitor is, and gives no weather. Off by default. See
  [the public demo](docs/configuration.md#public-demo).
- **Phone actions do what was asked, and Max no longer says it did what it did not.** Asked to switch the torch off
  as people do ("能帮我把手电筒关吗", "把它关了", "turn it off", "turn the flashlight off"), the relay sent
  nothing, and the model said it was done. The relay now understands these, and many more ways of asking for every
  action, in English and Chinese; "it" also means the torch or the music; and "turn it back on" turns on again what
  was just turned off.
  - A reply that says it did something on the device that was not sent ("好的，正在关闭手电筒") is cut off, and the
    user is told it was not done. The relay never carries out what only the reply said.
  - "开车的时候灯光暗" no longer turns the torch on, and "开始录像了吗" no longer starts a recording.
- **No made-up weather.** A user who shared no location got the weather of a place built into the relay (Seoul), and the
  assistant could call it the weather where they are. There is now no weather until the app sends a location, and the
  assistant says so. `DEFAULT_RIDER_LAT` and `DEFAULT_RIDER_LON` still set a place for such users; its weather is
  named as that place's. A location that arrives after the session started now brings the weather at once on every
  backend.
- **The assistant hears you in noise.** The `pipeline` and `local` backends and the app demo found speech by its
  loudness, and missed it once engine or street noise came within about 10 dB. They now use Silero VAD, a small neural
  network that runs inside the relay and needs nothing installed.
  - On the [audio test bench](docs/audio/test-bench.md) it finds 65 of 65 commands, where the old detector found 46. It
    finds one-word answers such as "Yes" and 对, which the old one dropped in noise.
  - On 200 recordings of real sounds, noise alone opened 17 turns instead of 207.
  - A cough or a click that opens a turn no longer leaves it open, and the live backends report when the user stopped
    speaking before the words arrive.
  - Max Speech no longer takes the assistant's own faint echo for the user.
- **The answer is no longer cut off by the question.** A backend may start answering before it has written the question
  down. The web app, the SDK, both phone apps and the relay's WebRTC transport stopped the answer when those words came.
  Only the start of speech, or a typed message, interrupts now, and the relay announces both.
- **English sessions on a small local model get answers.** Told what to say to another language, `qwen3:8b` said it to
  half of the plain English questions too ("I'm set to English. To talk in another language…"). For a local model that
  replies without a thinking step, the relay now judges the language itself: none of 40 English questions were refused
  in the same test. It goes by the script, so French in an English session is answered, in English.
- **The iOS app sends all of the microphone.** The phone hands over five 20 ms frames at a time, and the app had room for
  four, so it could lose one in five even on a good connection.
- **A lost microphone no longer leaves a silent session.** When a headset disconnects, the web app and the SDK carry on
  with the next microphone, or say that there is none. Safari's audio comes back after a phone call or Siri.
- **Clearer microphone audio in the browser.** Sound above 8 kHz is now filtered out before the audio is brought down to
  16 kHz. Much of it used to fold back onto the speech.
- **The phone apps keep to the audio contract.** The relay is told when the microphone is muted and what the phone
  already cleans, and buffered speech stops when the connection drops.
- **Muting no longer loses the question.** With the `pipeline` and `local` backends, muting right after a question left
  it unanswered, and the assistant could not be interrupted after unmuting. The question is now answered. OpenAI, Gemini
  and Grok with their own turn detection still wait for silence that a muted microphone does not send.
- **Noise suppression: when not to use it.** RNNoise raised Whisper's word errors from 12% to 19% on 335
  recordings, clean and noisy. The docs say so, and the Studio's setup file no longer turns it on for the engines that use Whisper.

- **Doubao is told what your backend says about a session.** The `context` stamped on a session token reached every other
  live backend, but not Doubao.
- **An expired turn instruction stays silent.** With Doubao, a prompt that went out of date while it was being made could
  still be shown, with a notice that the voice was unavailable, if its timer fired just before the clock.
- **The phone apps show Max's hummingbird.** They cannot draw an SVG logo they are served, so stock Max showed a
  motorcycle helmet in the top bar and in Settings. Both apps now recognise Max's own mark and draw a bundled copy. An
  owner's PNG logo is shown as before, and an owner's SVG still gives the device's mark.
- **The website works at every width and loads less.** Below 1180 px the header's links move into a menu; they used to run
  off the edge. Each public page is its own download: `/pricing` loads 312 KB of script instead of 556 KB. A link to a
  section of the homepage lands on it on a first visit too.
  - Each public page has its own title, description and link preview, and there are `robots.txt`, `sitemap.xml` and a
    page for addresses that do not exist (status 404; they used to show the homepage). **Set `TELEPHONY_PUBLIC_URL` or
    `CLOUD_PUBLIC_URL`** to the site's public address: without one, link previews have no image and there is no sitemap.
  - Faint text in five design templates is now readable (contrast of at least 4.5 to 1), icon buttons have names for
    screen readers, and the equaliser presets on the public pages are in Chinese as well.

- **Ten voice displays.** Five styles join `wave`, `bars`, `mirror`, `dots` and `ring` in the web, iOS and Android apps:
  `curve` (a smooth line over the spectrum, filled beneath), `ribbon` (a soft band about the centre line), `pulse`
  (rounded capsules that grow from the middle outward), `beads` (a bead on a stem for every band) and `halo` (a closed
  outline that swells round the centre). Each shows every state, has a still frame for reduced motion, and can be set
  as the relay's `visualizer` or picked under Settings → Appearance. The list of ids now lives in one place
  (`VOICE_VISUALIZERS` in `shared/agent.ts`), which the relay and the setup script read. On iOS and Android, thinking
  now shows the three dots over every style except the ring, as the web app does; before, only the wave drew them.

- **The Cloud console's Test tab shows its status on the Visor too.** It wrote "Connecting…", "Listening", "Thinking"
  and "Speaking" under the microphone button. A Visor above the button now draws them, follows the voice level, and
  shows thinking while a tool call is in flight. "Muted", "Ended" and "Something went wrong" are still written, the
  timer stays, and screen readers hear every state. The tool lines in the conversation log are unchanged. The README
  and `docs/cloud.md` say so, and the homepage's two Test tab recordings are made again with the Visor.

- **The homepage shows the ten design templates in the iOS app.** The apps section has a third recording next to the
  iPhone and Android demo rides: the iOS app's settings, switching through each template under Appearance, recorded in
  the iOS Simulator. It links to the list of templates further down the page.

- **The website and the README say what the product now has.** The landing page's heading still said "Five design
  templates" above a list of ten; the headings for templates and voice displays are now counted from the lists, so they
  cannot fall behind again. The page and the README also say that the voice display shows what the assistant is doing
  without status text. The Android and iOS READMEs, `docs/tools.md` and `docs/max-helmet.md` no longer describe written
  status lines that the apps stopped showing.

- **The web SDK is 0.3.0.** It is the first SDK version with the widget's Visor (below): the panel no longer writes
  the routine statuses, which a page that styled or relied on that text will notice, so the number moves to 0.3. It
  also carries the WebRTC changes made since 0.2.1. The wire protocol is still 1.

- **The Visor shows what the assistant is doing; the apps no longer write it out.** On the web, iOS and Android, the
  lines "Connecting", "Listening…", "Max is thinking…", "Max is responding" and "Looking that up…" are gone from the
  screen. The Visor shows each state instead: a sweep while it connects, the wave while it listens and replies, and
  three dots while it thinks or looks something up (the iOS and Android apps now draw the same three dots as the web).
  - Words stay where you have to read them: the greeting and how to start, one quiet line on how to stop or what to
    say, a dropped connection and its reason, a muted or paused microphone, and hazard call-outs.
  - Screen readers still hear the state. On the web it is a hidden live line; on iOS and Android it is the Visor's
    value for VoiceOver and TalkBack.
  - The Visor no longer shows listening before the assistant can hear. All three apps used to switch to listening as
    soon as the relay socket opened; they now keep the connecting sweep until the session has started.
  - While a session connects, the status badge at the top is its dot alone. Before a session, the iOS badge reads "Not
    connected" in a neutral colour instead of a red "Offline". The first start on iOS no longer shows a dropped
    connection behind the location question.
  - Loading is the same sweep: the web workspace while it loads, the Android map and gallery previews, and the iOS
    music card. With reduced motion (or Android animations off) each state has its own still frame.
  - The embeddable widget (`<voice-agent>`) follows. Its panel header has a small Visor in place of the words
    "Connecting", "Listening", "Thinking" and "Speaking", and a tool lookup shows as thinking. Only "Something went
    wrong" and "Session ended" are still written there. `strings.status` is unchanged and is what screen readers
    hear; a page that wants words of its own can show them from the `voice-agent:status` event. The drawing is the
    new `visor` part; the `status` part is now empty except for those two messages.

- **Your profile is in the top-right corner of the web app.** After signing in on the website, the voice screen shows
  who is signed in at the top right. Its menu has the account controls that used to sit inside Testing and
  Administration: copy the app token (administrators and reviewers), change the password, clear memory and sign out.
  Administration no longer has a button on the voice screen: an administrator opens it from the profile menu, and
  nobody else sees it. Testing and Administration no longer carry a profile of their own.

- **Tapping the Visor gets you online sooner.**
  - The iOS app opens the relay connection at once instead of first waiting for a GPS fix, which took up to 2.5 s with a
    cold GPS. A fix that comes later goes to the relay as soon as the session has started. The first time, the app
    still asks for location before the microphone, so the two questions never stack.
  - With Doubao, the relay no longer holds the session start for the weather lookup, which could take up to 4 s. It waits
    at most 0.4 s (`DOUBAO_WEATHER_START_GRACE_MS`); a reading that comes later reaches the assistant a moment after.
  - With WebRTC on (beta), the iOS and Android apps remember that WebRTC did not work on this relay. Tapping again within
    a minute goes straight to the WebSocket instead of waiting out WebRTC's 8 s again, and a relay with WebRTC off is
    not asked again until the app restarts or the relay changes.
  - The relay now counts how long sessions take to come online: `max_relay_sessions_ready_total` and
    `max_relay_session_ready_ms_total` on `/metrics`, the same in `/health`'s `metricsWindow`, and a `voice session
ready` log line with the time.

- **The iOS and Android apps have the twelve speaking styles too, and follow the owner's.** Until a listener picks a
  style in Settings, the apps no longer send one, so the relay uses the owner's `voice.style`; Settings shows it as the
  current choice. Android lays the twelve out in rows of three so they fit a phone.

- **Easier to build your own assistant, with more ways to make it yours.**
  - **Starters.** The configurator at `/build` now opens on twelve ready-made assistants: motorcycle co-pilot, cycling
    buddy, website guide, customer support, receptionist, shopping assistant, language tutor, bedtime stories, smart home,
    seeing assistant, fitness coach and companion, or a blank one. Picking one fills in every step: device, name, look,
    sound, speaking style, greeting and instructions, with the owner's own facts marked in [brackets]. Admin → Assistant
    settings offers the same starters.
  - **Personality.** A new step, also in Assistant settings, sets the speaking style, the greeting, what the assistant
    should know and do, and whether it waits for its name. These were only in the config file before.
  - **Speaking styles.** Twelve instead of four: calm, cheerful, professional, patient teacher, storyteller, caring,
    playful and coach join concise, friendly, technical and rally. The owner's choice (`voice.style`) is what the
    assistant uses until a listener picks their own in Settings. Software assistants now use the style too.
  - **Five more looks**: Paper, Blossom, Forest, Ocean and Mono, on the web, iOS and Android.
  - **Try it before you download it.** The configurator's last step lets you talk to the assistant you built: its
    greeting and example questions, read aloud in its speaking style by the browser's own voice, with no keys and nothing
    sent anywhere. Then a plain-language guide walks you through running it on your own computer.
  - On a phone, the configurator's preview no longer overlaps the step below it.

- **Settings, Testing and Admin are separate in the web app.** Settings used to hold the way into Testing and Admin,
  and the demo scenarios and voice diagnostics. Now the voice screen has its own **Testing** button, which opens a
  sheet with the demo scenarios, diagnostics, the conversation log and the way into the Testing workspace, and an
  **Admin** button for administrators. Settings keeps only the rider's own settings. The assistant settings (Studio)
  are under Admin. The logo at the top of the app, its sign-in page and its workspaces now goes to the website's home
  page, and in the app's header it is a little larger, in the sign-in page's proportion.

- **Navigation says when the map key is refused.** When Amap refused the relay's `AMAP_API_KEY` (most often because
  the key's IP allow-list left out the server's address), every route failed and the rider heard "I couldn't plan a
  route", as if the place were the problem. Now the rider hears that navigation isn't set up on this server, `/ready`
  warns `navigation-key-rejected` (or `navigation-quota-exhausted` when the daily quota is used up), and the log says
  once what Amap objected to. All three clear on Amap's next answer, without a restart.

- **A cut reply no longer plays on when the phone is busy.** Over WebRTC, the iPhone and Android apps drop the rest
  of a reply the user cuts short, for a second at most. That second was timed on the clock, so when playout ran late
  (a busy phone, or a slow test machine) the end of the cut reply was still waiting in WebRTC's buffers once the
  second ran out, and it played. It is now a second of the voice itself. This is what failed the iPhone WebRTC test on a
  slow CI machine; an iPhone test of the crash alert's retry timer now waits as long as a busy machine needs.

- **The architecture, drawn and animated.** Eight diagrams show how Max fits together: one spoken turn, the WebSocket
  and WebRTC transports, tools, who may connect, phone calls, device actions (navigation) and a production deployment.
  Packets move along each connection and step-by-step flows light in turn. They are on the website at
  `/architecture` (in Chinese or English, with a button to pause them, and still for visitors who ask for reduced
  motion), in the README, and in [docs/architecture.md](docs/architecture.md) with Mermaid sequence charts. One source,
  `src/architecture/diagrams.ts`, draws both; `npm run docs:architecture` writes the files the README shows and
  `npm run check:architecture`, part of `npm run check`, fails when they are out of date.

- **Navigation starts for the ways people actually ask.** The relay only started guidance for a few fixed phrasings
  ("导航去X", "navigate to X", "take me to X"). Anything else, such as "Navigate me to the airport", "How do I get to
  the station?", "导航天安门", "我想去天安门" or "去机场怎么走", went to the model, which isn't allowed to give
  directions itself and so refused. The relay now recognises those and more in both languages, and "stop navigating",
  "cancel navigation", "关闭导航" and "不导航了" end guidance. Look-alikes such as "导航怎么用", "我想去睡觉" and "get to
  the point" still don't start it.
- **`/ready` warns when navigation would use the demo route.** A production relay without `AMAP_API_KEY` plans every
  route on the built-in demo route, wherever the rider asked to go. It now lists `navigation-demo-routes` under
  `warnings`.
- **The assistant answers only in the language chosen in the app.** With English chosen it answers only in English,
  and with Chinese chosen only in Chinese. Spoken to in another language, it says, in the chosen one, to change the
  language in the app's Settings, instead of switching. What the wearer last spoke no longer pulls the session into
  their language. An app that sends no language keeps the old behaviour.

- **Stronger password hashing, and no claiming a new relay.**
  - Passwords in the relay's accounts and in Max Cloud are hashed with scrypt at N=2^15, r=8, p=3 (32 MiB), one of
    OWASP's recommended settings, instead of Node's defaults. Existing passwords still work, and are hashed again with
    the new settings at their owner's next login. Nothing to migrate.
  - In production, the first account (the admin) now takes the relay token. With no `RELAY_AUTH_TOKEN` set,
    registration is refused until one is, instead of making whoever reaches a new relay first its admin.
  - The Render guide said to register at `/app`, which a relay with a token refuses: it now says to open
    `/app?token=<RELAY_AUTH_TOKEN>`.
- **Password reset for the web app's accounts.** An admin makes a single-use reset link with **Reset password** on an
  account in the Admin workspace and sends it to its owner. The link works once, for 24 hours. Using it sets the new
  password, signs the account out on every other device, and signs the browser in. If the only admin has forgotten
  theirs, the operator runs `npm run accounts:reset-link -- <username>` on the relay host, which asks the running relay
  with `RELAY_AUTH_TOKEN`. Before, a forgotten password meant deleting the account, its memory included, or editing
  `accounts.json` by hand. See [Accounts](docs/security.md#accounts).
- **Invitation links work again.** Links to join the relay's web app pointed at `/`, which became the public landing
  page when the app moved to `/app`, so the invitation was never seen. New links point at `/app?invite=…`, and links
  already sent still work. Around them:
  - Opening an invitation in a browser that is already signed in, in the app or in the Max Cloud console, now says so
    and offers to sign out, instead of opening the signed-in account as if the link did nothing.
  - A link that picked up a stray full stop or bracket in a chat app still works.
  - On a relay with `RELAY_AUTH_TOKEN`, the sign-in page no longer offers registration to people the relay would
    refuse (`/health` reports `auth.inviteRequired`), and the operator can make the first account with the token
    while `AUTH_REGISTRATION=off`.
  - Registering, and making an invitation, now answer only once the account or invitation is saved, and say so if it
    could not be.
  - Guesses at the current password when changing it are held back per account, as logins are.

- **Direct SIP calls (beta).** A SIP trunk or a phone system can call the relay itself, with no carrier in between.
  Set `SIP_LISTEN` and `SIP_ALLOWED_SOURCES`: see [direct SIP](docs/telephony.md#direct-sip-beta). Calls are answered
  with G.711 or Opus audio, keypad digits, barge-in, hold and digest authentication. With `SIP_TRUNK` the relay also
  places calls through the trunk, for `POST /v1/calls` and campaigns with `"carrier": "sip"`, and with
  `SIP_REGISTER=on` it registers with the trunk or PBX. `transfer_call` works on SIP calls (blind transfers with
  `REFER`), session timers keep calls whose other end vanished from holding a line, and the other side may change codec
  mid-call. Calls can be encrypted: SIP over TLS (`tls:` addresses with `SIP_TLS_CERT` and `SIP_TLS_KEY`, and
  `sips:` trunks whose certificate is checked), and SRTP audio with SDES keys (`SIP_SRTP`). CI phones the relay from
  Asterisk (over UDP, TCP, and TLS with SRTP) and SIPp, has the relay register with Asterisk and place calls through
  it (one encrypted), has Asterisk carry out a transfer, and keeps a call going past two session refreshes. The docs
  cover connecting Twilio Elastic SIP Trunking, Telnyx and Asterisk, the ports and certificate renewal in
  [deployment](docs/deployment.md#direct-sip), a checklist for the first real call, and what to do when a call does
  not work.
- **Warm transfers over direct SIP.** With `TELEPHONY_WARM_TRANSFER` and a `SIP_TRUNK`, the relay calls the
  destination itself while the caller hears ringing, the assistant tells whoever picks up who is calling and why (and
  with `confirm` waits for a key press), and the relay joins the two calls. When nobody takes it, the caller is still
  with the assistant, which is told why. See [warm transfers over SIP](docs/telephony.md#warm-transfers-over-sip).
- **WebRTC in the iOS and Android apps (beta).** The **WebRTC voice** setting sends the app's session over
  [WebRTC](docs/webrtc.md#in-the-ios-and-android-apps) when the relay offers it, and falls back to the WebSocket
  wherever it cannot. The apps keep their own audio engines and echo cancellation; on Android that takes a small
  native audio device, which `android/scripts/check-webrtc-abi.py` keeps in step with the WebRTC library.
  `ios/scripts/test-webrtc-relay.sh` and `android/scripts/test-webrtc-relay.sh` test them on a simulator and an
  emulator against local relays, in CI too.
- **WebRTC comes back after a fallback.** A session that could not use WebRTC no longer stays on the WebSocket until the
  next start: a reconnect a minute or more later tries WebRTC again, in the web SDK and both apps, unless the relay
  said it has WebRTC off. `GET /metrics` counts what became of WebRTC offers (answered, connected, never connected,
  and refused by reason), so an operator can see how often clients fall back and why. See
  [watching it](docs/webrtc.md#watching-it).
- **No WebRTC noise from relays that do not offer it.** `session.started` now says `webrtc: true` when the relay takes
  WebRTC offers. When a session starts without it (the relay has WebRTC off, or is older than WebRTC), the web SDK
  remembers that relay in the page's `localStorage` and stops asking it, so later page loads no longer send a request
  that fails with a 404, or with an error in the browser's console. It asks again as soon as the relay says it has
  WebRTC.
- **How WebRTC sessions sound.** Every 10 seconds the web SDK and the iOS and Android apps tell the relay what their
  WebRTC stack measured of the agent's voice: packets lost, audio concealed that could be heard, and jitter. `GET /metrics`
  has them as histograms by platform, so an operator can see whether calls over WebRTC sound good on phones and in
  browsers, and spot a release that makes them worse. See [how it sounds](docs/webrtc.md#how-it-sounds).
- **WebRTC replies end cleanly.** When a reply stopped on a sound, or the user spoke over it, the listener's phone
  or browser drew the last sound out for about half a second, because the relay sent nothing after it. The relay now
  ends every reply with 100 ms of silence, and fades a cut reply out over 20 ms first. In Chromium, the audible made-up
  audio after a reply fell from about 440 ms to under 50 ms.
- **Security fixes from code scanning.**
  - Every HTTP route is rate-limited per client address, 1,200 requests a minute by default
    (`RELAY_RATE_LIMIT_PER_MINUTE`, `off` to turn it off), under the routes' own limits.
  - The nightly backend check names each API key it uses, so the runner no longer receives every repository
    secret.
  - The SDK widget shows a picture only from an http(s), blob or image data address.
  - The template try-page and the web-embed example no longer send error details to the browser.
  - The voice-check summary escapes backslashes.
  - Defence in depth where the code was already safe: recording paths, the map proxy's hosts, Max Speech voice ids,
    the logo upload check, the knowledge importer's HTML stripping, and the RDK bench server's gallery paths and
    download name.
- **The contact address is a setting.** `CONTACT_EMAIL` sets where users write for an account, an invitation or
  help: the sign-in page, the console (its footer, the sign-up's invitation link and adding balance) and the pricing
  page show it, and `/health` reports it. Without it they show no address, and the pricing page's buttons for Max
  Cloud and Enterprise link to the project's issues. Before, every relay showed the maker's address, built into the
  web app.
- **Admin → Studio is now Admin → Assistant settings** (管理 → 助手设置), and so is its row in the app's settings
  sheet. Only the name changed: it edits the running relay's assistant, as before, and `#/admin/studio` links still
  open it. "Studio" now means only the Max Cloud project editor in the console.
- **The Studio's Install tab is now Where it runs**, and covers every place an agent can live, for someone who has
  never set up voice before: website (as before), phone app, Linux board, ESP32 microcontroller, phone calls and your
  own server, online or fully offline. It asks plain questions (who runs the voice, live or step by step or offline,
  what the hardware already does) and gives finished files with placeholders for every key, steps to run them, and a
  glossary of voice terms. See [Running Max Cloud](docs/cloud.md#the-studio).
- **`examples/esp32-client`**: a reference client for an ESP32-S3 with an I2S microphone and amplifier, as an Arduino
  sketch. It has not yet been compiled or run on hardware.
- **The reference device client takes `--token-url`** (`MAX_TOKEN_URL`) to fetch a fresh session token before every
  connect, so a board can use a Max Cloud project, and `--token-url-key` and `--device-id` for the endpoint that
  hands them out.
- **A working agent in a minute: `npm create max-agent`.** It asks what you are building and which voice backend to
  use, downloads the kit, puts the template's assistant, tools and test conversations at the project's root, writes
  `.env` with fresh secrets, installs, and opens a page to talk to the agent (`npm run try`). Three templates, each
  with three tools on sample data: a receptionist that books appointments, store support for orders, stock and
  returns, and a smart home for lights and heating. In a checkout, `npm run template` applies one in place. CI runs
  every template's conversations through a relay, and makes, installs and talks to a project made from the commit.
  See [templates](templates/README.md).
- **Deploy a template in one click.** A Deploy to Render button (`render.yaml`) runs a starter template on the relay's
  Docker image with a disk for accounts; Railway's steps are in [deployment](docs/deployment.md#railway).
  `MAX_TEMPLATE` names the template to run when there is no `assistant.config.json` of your own, and the image now
  carries `templates/`.
- **The nightly live check runs the templates too**: each template's `agent-tests/live.json`, on every backend that
  takes typed turns, so the model has to pick each template's tools by itself.
- **Every live voice backend is checked every night.** `npm run voice:check` speaks a recorded question to a running
  relay as microphone audio and checks that the backend heard it, answered and answered out loud, with the time to the
  first sound. A nightly workflow runs it against OpenAI Realtime, Gemini Live, Grok Voice, the OpenAI pipeline and
  Doubao with real keys, and has the backends that take typed turns call the example shop's tools
  (`examples/agent-tests/live`). A backend without a key is skipped. See
  [testing your agent](docs/testing-agents.md#checking-a-voice-backend-by-speaking-to-it).

## 2026-12-05 — Crash alerts without a voice session and fixes across the kit

Most of what changed fixes behaviour a working setup would not notice. These it would:

- **Crash alerts reach the relay without a voice session.** `POST /crash/alert` and `POST /crash/cancel` take the
  same events the socket carries, from the relay's own credentials (not a Max Cloud project's token), and cost no
  voice minutes; the iOS and Android apps use them when hands-free is off or the relay has closed the session (idle,
  out of minutes). The relay remembers an incident for an hour, and at most 500 of them, so an alert sent again is
  recorded and notified once unless its notification failed, which is retried, and one that arrives after its cancel
  is not taken. A cancel sent again is recorded once and its contact told once; a cancel for an alert whose
  notification failed sends no false-alarm message, because nobody was told of the crash. Sending follows one rule on both
  phones: a socket send is not a delivery, so a cancel is always posted and an alert is posted as well once two
  socket sends went unacknowledged; an unacknowledged alert is tried again after 1, 2, 4, 8, 8 and 8 seconds and then
  every 30 seconds. A 400 stops it and tells the rider to call for help. A 401 or 403, or a 1008 close, pauses
  delivery with that credential without stopping the incident, and the alert goes out at once when the relay accepts
  the credential again. A cancel the relay has not taken is never dropped without a word: the rider is told that
  their contact may not know they are safe. An answer about the alert that arrives on the cancel's own request is
  never forgotten, however old the incident: the relay saying the alert was taken is what makes that warning owed.
  A refused credential shows the sign-in notice on the crash screen again each time, not only the first. The SMS map
  link is in the map's own coordinates (GCJ-02).
- **The crash check-in is stricter about what cancels it,** the same way on both phones: a negation ("I don't want to
  cancel", "不是没事"), a question ("没事吧") and any of the phone's own crash lines heard back through the microphone never
  cancel (the English "may not know" line contained "false alarm", which cancelled a later crash). Crash lines never
  cut each other. The English line now tells the rider that saying "I'm OK" works. The crash call dials the emergency
  number of where the phone is (120 in mainland China, and when the place is unknown), and the siren plays on its own
  channel, so cutting the assistant's speech no longer cuts it.
- **A crash incident has the phone to itself, the same way on both phones.** Every line the phone speaks or shows
  for a crash (the check-in, the acknowledgement, the sign-in and call-for-help notices) is worded the same on iOS
  and Android in both languages. While an incident is open the assistant is not heard and nothing else is said or
  played: a hazard alert is neither said nor shown, a device command still under way that the incident refuses is
  answered `denied` with `crash.incident` and nothing comes of it later, and opening the gallery or playing music is
  refused with the same reason, for which the relay says why. A call or a message the rider asks for still goes
  through, and no permission is asked for during the incident (a message is not refused for want of a speed
  reading); iOS closes every sheet, alert and picker it had open. A phone call holds a crash line it cut, and the
  line is said once the call is over; the countdown goes on, the siren pauses and comes back, and on Android a call
  that only rings is not a call. When the cancel of an alert the relay took cannot get through, the phone shows a
  notice and says so; closing the notice closes the reminder only, and the cancel is still retried until the relay
  takes it. That "may not know" line is not cut or talked over by a hazard alert or the assistant's reply, and one
  owed for an earlier incident waits until no incident is open and is said only while its notice is still up; on
  Android one the phone's voice had not begun is taken back when the new incident starts, so none of it is heard over
  it. On Android a call in another app over the internet holds the crash lines and silences the siren like a cellular
  call, including when hands-free started while that call already had the phone's communication mode: that mode is
  the other app's then, the crash lines wait for the call, and ending hands-free leaves the mode to the call. A
  crash post is never sent without a credential: a cancel brought back from disk waits for one. The notice is closed
  only by its labelled button, a crash line whose finish is never reported counts as finished after a bound, and a
  delivery attempt is counted only when something was sent. A device command still under way when hands-free ends is
  answered `failed` with `action.cancelled`.
- **The phone apps send their credential in an `Authorization` header,** not in the URL, and retry a connection the
  relay refused with 408, 429 or a 5xx instead of ending hands-free. The Android app no longer sends it to `/health`
  and `/brand/logo`, presents a sign-in only to the relay that issued it, and takes a release build's default relay
  address from `MAX_RELAY_HOST`, as on iOS. A login session now belongs to the relay that issued it on iOS as well,
  where the token and its relay are kept together in the Keychain: both phones show "Signed in on <host>", send the
  username only to that relay, and end the session there when the rider signs out. After a 1008 the account settings
  open only once a crash incident is over, and a sign-in made while they are open restarts hands-free (on Android
  only with the app in front); one asked for because a crash post was refused restarts nothing. Android's crash
  notification is public and top-priority, so it shows over the lock screen with its Cancel button; it does not take
  the whole screen over a locked phone.
- **Reserved user ids.** `anonymous`, `phone`, `other` and `project:*` are the relay's own usage buckets: a session
  token minted with the relay's credentials, a call or a campaign of the relay's own that names one as `userId` is
  refused with 400 (on an open relay, minting any token with a `userId` is refused with 403). Max Cloud projects keep
  every id but `anonymous`.
- **Dictated messages.** "给老王发短信说别迟到" sends that message: the words of a message are no longer read as a
  command or a refusal. A call for help inside one still dials, and a command said before it is done first.
- **Phone calls.** Every outbound call asks the carrier for status callbacks, and a ringing call holds a line, so the
  429 of a full relay counts calls that have not been answered yet. When the caller's stream stops while a transfer
  is being asked for, the carrier's refusal is recorded as the caller's hang-up it was, not as a transfer.
- **Voice backends.** On Doubao, what the model went on to say after the relay cut a reply (a turn prompt, a device
  action's real outcome) is no longer shown or spoken, a software assistant (the `app` device) gets no ride context or
  device commands, and a turn prompt follows the session's language. With a wake word, a guardrail no longer speaks
  to, or hangs up on, someone who was not talking to the assistant; with none, a turn whose transcript is late is
  answered. A message typed while the wearer is still speaking replaces that spoken turn: what was transcribed of it
  stays on screen, nothing more of it is acted on, and its remaining words are not taken for a new turn. The
  follow-up window for a wake word is counted from the end of a turn's speech, not from when its words were written
  down. On Gemini, a reply that may answer speech whose words are still to come, including what the model makes of a
  tool's result, is held until it is done and judged on every turn heard while it plays, so a reply to something not
  said to the assistant is neither heard nor run, and a fresh "Max …" opens a new turn instead of being appended to
  the last one. Talking over such a continuation without saying words no longer ends the turn and cancels the reply:
  the turn is settled by words arriving while it plays, or by its ending with none. A line the relay asks the backend to say (a greeting, a device result, a navigation prompt) is heard
  as that line: a reply is not taken for it, and one given up because its time ran out is counted expired and its
  synthesis stopped, on the board too, where the caption is what remains of a line never said. A helmet or glasses session that resumes keeps its flow's agent and values and does not greet again. On
  the pipeline and local backends, a relay note to the model (a device's result, a rule it broke) travels with the
  next turn, not as a system message in the middle of the conversation, which several local models refuse. A device that declared its own noise suppression is not cleaned a
  second time by `NOISE_SUPPRESSION=on`.
- **Web app.** The helmet page says why a session failed or ended (it kept that to itself), stops reconnecting after
  the closes the protocol calls final (4003, 1008), checks the account and asks for a sign-in at once on a 1008, and
  resumes the conversation after a dropped connection. The Studio keeps the settings and logo it had when a config
  file cannot be written, and answers 500.
- **SDK.** `new VoiceAgent(...)` throws for a client tool the relay would refuse (no description, one over 1,024
  characters, parameters that are not an object schema); the widget shows the error and keeps the client it had.
  `interrupt()` over WebSocket drops the rest of the reply as it arrives, not only what the page had queued. The
  camera goes off when a session fails.
- **`/ready`** reports companion storage trouble as `companion-storage-unavailable: …`, in the style of its other
  issue codes, and recovers when the next write succeeds; before, one failed write kept `/ready` at 503 until a restart.
- **Board client.** A hazard with no time-to-collision is no longer refused by the relay, the HUD escapes what it
  shows and survives a bad frame from a peer, the mixer follows the playback card, and `max-aec --offline` reads WAV
  files as ffmpeg and sox write them and refuses rates it cannot process; CI builds `max-aec` and checks that.
- **Speech server.** The sentence chunker keeps closing quotes and brackets with their sentence and does not break at
  `p. 5`; `nb`, `iw`, `in` and `ji` are taken as the languages they name; `verbose_json` always carries a language
  string.
- **Tools and examples.** The reference device client stays stopped when the relay ended the conversation, including
  a guardrail's `endConversation`, and starts
  a new one, never a resumed one, when its wearer speaks after an idle close. `npm run agent:test` stops a simulated
  conversation the relay ended without failing it, and refuses a scenario with an empty list of checks or a
  `sessionEnded` reason the relay does not send (`agent`, `idle`, `max_duration` and `guardrail` are the ones it
  sends). The command-line tools run from a path with spaces, a URL-escaped path or a symlink. The dead-code check
  now covers the board client.
- **Smaller fixes a working setup could notice.** Off-route guidance interrupts at once and every navigation prompt
  has a maximum wait; only the newest overlapping reroute applies; WebRTC capacity is rechecked after its module
  loads; the idle sweep skips sockets already closing; recording retention keeps cleaning after one file fails; a
  forced shutdown also closes the carrier's sockets; an embedded session's time limit is recorded as `max_duration`,
  not a disconnect. A campaign is refused up front when it asks for voicemail on a carrier that cannot detect
  answering machines, a carrier retry of an answered call reuses its live stream, and an order the provider never
  gave a payment QR code to is closed instead of swept forever. A first Studio edit of a flow or logo, or removing a
  startup voice id, writes the whole startup config instead of a one-key file that would win at the next start; Reset
  to defaults says when the logo could not be removed; invitation errors and a manual-copy link show, and revoking an
  invitation on a relay without Max Cloud answers 503 instead of claiming nothing was removed; the
  operator scripts (`cloud-credit`, `cloud-reencrypt`, `cloud-settle`) refuse to run against an empty database. The
  board's playback keeps pumping audio queued after a flush, a poweroff that cannot start logs it, losing the relay
  takes the HUD offline, UTF-8 split across vision chunks is decoded whole, two rides started in the same second get
  distinct directories, and `provision.sh` takes cleartext `ws://` only to the loopback addresses the agent itself
  treats as loopback. The speech server accepts the legacy voice ids it still speaks, closes a synthesis cancelled
  before its first step, and its command line misused prints an error and exits 1.

## 2026-12-03 — Doubao instructions, a working dev server and documentation that matches the code

- The Doubao backend now gets the assistant's `instructions` from `assistant.config.json`. It was the only backend
  that dropped them; every other engine adds them after the persona. On Doubao they follow the relay's own sections,
  come ahead of remembered conversation text, and are kept when `DOUBAO_SYSTEM_ROLE` replaces the persona.
- `npm run dev` works again. Since 0.2.0 the Vite dev server proxied every `/brand/` request to the relay, and the
  relay answered Vite's own module requests with `index.html` or `404`, so the landing page and the helmet HUD
  crashed on load with "Failed to fetch dynamically imported module"; from 0.2.1 the console too, through the
  `/sdk/` proxy. The relay now receives `/brand/logo` and the built SDK, and Vite serves the brand files and SDK
  sources its own modules import.
- The relay image takes a `GIT_COMMIT` build argument. Built with
  `docker build --build-arg GIT_COMMIT=$(git rev-parse --short=12 HEAD)`, `/health` and the web client report that
  commit; a plain `docker build` reports `local`, and the deployment guide says so. CI builds its image with the
  argument and checks the answer of `/health`. The build context no longer includes `deploy.local.env` (the deploy
  host and key), `tests/`, or the speech server with its virtualenv.
- `.env.example` matches the relay: 35 settings it reads were missing (`PORT`, `MAX_SPEECH`, the per-stage deadlines,
  the self-hosted endpoint overrides and others), six lines that held several settings each are one setting per line,
  the weather, Telnyx and Alipay comments say what the code does, and `DOUBAO_BOT_NAME` and `DOUBAO_SYSTEM_ROLE` are
  commented out: set, they replaced the assistant's name and persona on Doubao for anyone who copied the file.
- READMEs and docs: the Chinese README has the phone calls, the whole conversations, the MCP and knowledge-base tools
  and the four guides the English one lists. Both name the key the local Docker stack needs, the endpoints that need
  none, Apple silicon for `start-speech.command`, and which copy of the configuration the Studio writes. The
  documentation index lists all 26 guides, and two broken `embedding.md` links point at the session-token section.
  `start-speech.command` runs uv with `--frozen` like every other caller, so starting it can no longer rewrite
  `uv.lock`.
- Tooling: `npm run check:tests` type-checks `tests/` under the relay's strict flags, as part of `npm run check`.
  Its 763 errors are fixed without a test asserting less, and the eleven local copies of a resolvable promise give
  way to `Promise.withResolvers`. The web client's `signup` takes the invite as optional, as the relay does.
  `vite.config.ts`, `vite.sdk.config.ts`, `examples/` and the Android QA scripts are type-checked, the two
  AudioWorklet processors are linted, the test run no longer prints a `node:sqlite` experimental warning from every
  worker, and CI pins uv 0.13.10, the version the speech image builds with. vite 8.4.1, @vitejs/plugin-react 6.3.1,
  @playwright/test 1.65.2, concurrently 10.1.0, knip 6.50.0, prettier 3.10.2, and `@types/node` 22.20.7 to match the
  Node 22 the relay runs on (it was 26).
- The settings screens show each voice backend's description in the language of the interface. The relay sends a
  Chinese line (`descriptionZh`) next to `description` in `/health` and in the Studio's backends; the web helmet
  settings, the Studio's backend setup, and the Android and iOS apps show the one their interface uses, and the
  English one on a relay that predates the field. A local backend that is off (local models, local realtime, Max
  Speech) says "not set up yet" (`尚未配置`) instead of "needs API key" in the web helmet settings and in both apps.
- Tooling: `.nvmrc` names the Node 22 that CI and the release workflow build with, and both read it from there.
  werift is 0.29.3. It now authenticates the other side of a DTLS 1.2 handshake, and Firefox connects to the relay
  over WebRTC: with 0.28.0 the handshake stalled in 13 of 21 attempts, and the SDK, which waits 8 seconds for the
  connection, ran those sessions over the WebSocket. werift now fails a peer that finds no free UDP port while its
  answer is being written (on Linux), so the relay lets that answer be written and, on every platform, refuses the
  offer with `503` as before rather than `400`. typescript-eslint is 8.74.0: its parser takes `@typescript/native`
  (tsgo) from the 7.1.0 beta on as an optional peer, so the kit names `7.1.0-beta`, and the parser now requires
  `minimatch` 11 itself, which makes the override that forced it unnecessary.

## 2026-11-30 — Per-user usage retention and GitLab dependency audit

- Max Cloud keeps per-user usage for 13 months, the current one and the 12 before it. The relay deletes older months
  every hour, `GET /v1/usage` and the console's usage route refuse them with `400` ("Usage is kept for 13 months.")
  instead of reporting them empty, and the Studio's **Usage** tab lists 13 months instead of 24. The ledger, and the
  customer's own usage and bill, are unaffected.
- GitLab's pipeline runs the same `osv-scanner` dependency audit as GitHub's, over every lockfile, on each push.
- The speech server no longer starts speaking a `/v1/audio/speech` sentence for a client that left while it waited
  for the voice engine. It checks for the disconnect when the engine becomes free, not only every 50 ms, so a
  request the relay dropped on barge-in cannot take the engine from the next one.

## 2026-11-27 — Per-user limits on Max Cloud

- Max Cloud now counts usage per end user as well as per project. A session is booked to the `userId` on its session
  token (the website embed and the Studio's tests have none), per project and per UTC calendar month, in seconds and
  sessions, in the same transaction as its charge; the user is recorded on the session's checkpoint row too, so a
  session a crashed relay left is still booked to them.
  Counting began with this release: sessions booked before it are in the ledger and in no user's row, so in the month
  of the upgrade the report and the per-user limit see less than the ledger holds.
- A project has a second limit, **Per-user monthly minutes limit** (Studio → Settings, `perUserMonthlyMinutes`: whole
  minutes from 1 to 250,000, or none). For a user at the limit the token mint with the project key is refused (`403`),
  their new sessions are refused, and their open ones are closed with code `4003` ("This user has used their minutes
  for this month.") at the next 5-second check, counting their sessions still open and those running on another relay.
  Sessions without a `userId` are never held by it. A `userId` of `anonymous` is refused at the mint.
- Usage per user is reported by project key: `GET /v1/usage?month=2026-11[&userId=][&limit=][&offset=]` has the
  relay's own usage report's shape (without tool calls), lists the heaviest users first, 1,000 per page, says
  `userCount`, and shows only the key's project; a key gets 60 reports a minute. The console route is
  `GET /cloud/api/projects/:id/usage`, and the Studio's new **Usage** tab shows a month's minutes and conversations per
  user (the 50 heaviest) for the current or an earlier month, with each user's share of the limit.
- The Cloud conversation webhook carries the user as `session.userId` when the session token named one.
- Deleting a project erases its per-user usage in the same transaction, and nothing of it is written afterwards. The
  rows are in the database backup and kept until the project is deleted; an index serves each month's report without
  sorting it.
- The pricing page and docs/pricing.md say what Cloud does: usage is counted per project and per user, with a monthly
  minutes limit for each.

## 2026-11-26 — 0.2.1, dependency upgrades and our own dependency audit

- The kit is 0.2.1. Its tag ran the release workflow end to end for the first time: the whole CI, then the Android job,
  then a draft holding the unsigned APK and AAB.
- Dependabot is off. In its place the **Dependency audit** workflow runs osv-scanner over every lockfile on each push
  to `main`, each pull request and every Monday; `osv-scanner.toml` lists the one advisory accepted on purpose
  (activesupport, which only CocoaPods uses and cannot move past 7.2 yet) with its reason and a date to look again.
  CocoaPods itself has no advisory data anywhere, so the AMap pods are checked by hand (docs/security.md).
- Android: AGP 9.5.3, core-ktx 1.19.1, lifecycle 2.11.1, Compose BOM 2026.11.01 and OkHttp 5.5.1, which need
  `compileSdk` 37.2 (`targetSdk` stays 36). Gradle dependency locking is on, so the audit sees the Android tree, and a
  dependency changes only with `--write-locks`. Fifteen known vulnerabilities in transitive dependencies are fixed by
  constraints that name each advisory: guava in the app (pulled in by CameraX and media3) and guava, commons-lang3,
  httpclient, Bouncy Castle, jose4j and jdom2 in the test, lint and build tooling. JUnit stays on 4 and Kotlin on
  2.4.21 (2.5 is not yet stable).
- iOS: AMap3DMap-NO-IDFA 11.3.100, AMapFoundation-NO-IDFA 1.9.4, activesupport 7.2.4, json 3.2.0.
- Speech server: mlx-audio 0.6.8, openai 3.59.0 (development), uv 0.13.10 and the latest python:3.12 image.
- npm: @types/node 26.6.11, @types/react 19.3.3, vitest 5.1.2; everything else was already current. typescript-eslint
  stays on 8.72.0 with the minimatch override until its optional TypeScript 7 peer accepts a stable release.

## 2026-11-26 — Account recovery, release builds and loose ends

- Pushing a kit tag (`v*`) now attaches the Android app to the draft GitHub release, not only the kit and SDK. The
  release workflow builds `bundleRelease` (the AAB) and `assembleRelease` (the APK), reads the version and build number
  back from the APK, and checks that both files are signed or not as intended. With the four signing secrets set
  (`ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD`) the files are
  signed; with none set they are built unsigned and named `-unsigned`; with only some set the job fails. Nothing is
  uploaded to Google Play — that needs the owner's Play Console account (android/README.md).
- `versionCode` is the workflow run number, and `versionName` now comes from the tag (or `-PversionName=` locally)
  instead of being hard-coded to `1.0.0`, so the release APK and AAB carry the tagged version.
- The iOS CI job now also builds the app for the simulator in Release (`CODE_SIGNING_ALLOWED=NO`), so whole-module
  optimisation and Release-only code compile on every push instead of only in Debug. ios/README.md records exactly what
  a TestFlight or App Store upload would need (a distribution certificate, a provisioning profile and an App Store
  Connect API key as secrets); the workflows still stop at the simulator for lack of the owner's Apple account.
- A Max Cloud customer can now change their password and sign out everywhere, and can be helped back in when they
  forget their password. The console's **Account** area changes the password (current password plus a new one, the
  sign-up rule) and ends every other session of the customer, so a stolen token dies with the password while the
  device that made the change stays signed in; **Sign out everywhere** ends every session, this one included. The
  relay sends no email, so a forgotten password is recovered by an operator: `npm run cloud:reset-password --
<email>` prints a single-use link (`https://<relay>/console/reset?token=mcr_…`, at `CLOUD_PUBLIC_URL` or the
  relay's public address), valid 60 minutes and replacing any earlier one, stored only as a hash; its page sets a new
  password and signs the customer out everywhere. An unknown, used, replaced or expired link gets one and the same
  refusal, and password changes and resets are rate-limited with the existing `cloud-auth` bucket. A login that
  verified a password just before a change or reset committed can no longer mint a session that survives the revoke;
  a password change and a sign-out-everywhere also kill any outstanding reset link; and wrong current passwords are
  throttled with the login backoff (429 with `Retry-After` once the account's failures add up across addresses). See
  docs/cloud.md (Account security and recovery).
- The pricing page and docs/pricing.md no longer promise what Max Cloud does not do: it runs one relay process (no
  "scaling") and counts and caps minutes per project, not per end user. Per-user metering and limits stay with a
  self-hosted relay. Moving between Cloud and self-hosting also changes how session tokens are minted, not only the URL.
- The helmet's quietest volume level is now a setting, `MAX_VOLUME_FLOOR` (a percent from 1 to 90; unset, the levels
  stay at 1/7 … 7/7). The seven levels spread evenly from it to full. How quiet the floor sounds depends on the codec,
  so rdk/README.md describes tuning it by ear on a board.
- docs/cloud.md has a checklist for the first real WeChat Pay and Alipay payments (notification, sweep, expiry and a
  manual refund), since those providers are tested only with locally signed messages. The relay does not handle
  refunds; a refund made in the merchant platform is taken off the balance with `npm run cloud:credit`.
- GitLab's `web:check` failed at `npm audit` on every commit since the audit was added: the runner installs through a
  mirror with no audit service. The audit now asks registry.npmjs.org.
- The iOS bootstrap check accepts the CocoaPods 1.17 the lockfile pins; it still required 1.16 and failed on a fresh
  setup.
- minimatch, used only by the lint tooling, is overridden to 11.0.1 or later for a denial-of-service advisory. A newer
  typescript-eslint would bring it too, but its optional TypeScript 7 peer conflicts with this repository's
  `@typescript/native` on npm 10, which broke `npm ci` in CI.

## 2026-11-26 — Second round of gap fixes

- `/ready` now checks that Max Cloud's database can be opened, read and written, and answers `503` with
  `cloud-storage-unavailable` when it cannot: it reads a customer and commits one probe write, at most once a minute.
  Before, a full, locked or unwritable `cloud.sqlite` still answered ready while signups, sessions and payments failed.
- Public payment notifications (`POST /cloud/pay/:provider/notify`) are now limited to 16 KB and 600 a minute per
  address, counted before the body is read, so a flood of forged notifications cannot crowd out live audio. A
  notification refused for the limit is answered exactly as a failed one is, which both providers retry (WeChat Pay up
  to 15 times over about a day, Alipay 8 times over about 25 hours); the sweep and the console's polling still credit
  the order.
- Starting a top-up is throttled: at most 10 a minute per customer and 60 a minute per address, so a customer whose
  provider keeps failing cannot hammer the merchant API. The five-open-order count and the insert now happen in one
  transaction, so two relays sharing a database cannot both take the last place.
- Deleting a Max Cloud project now erases everything its deletion need not keep, in the same transaction: its
  transcripts and saved revisions, and on its row its project key, model key, webhook secret, trace headers,
  assistant name, instructions, greeting, Studio settings, public embed id, monthly minutes limit and revision. It
  used to keep all of that indefinitely. A deleted project keeps only its id, its owner, its name, its backend and its
  dates (created, deleted, first website conversation), which is what the activation metrics and past usage need;
  projects deleted by earlier releases have the rest erased the next time the database is opened.
- A running Max Cloud session no longer runs on through a store outage: after its checks have failed for 30 seconds
  (its checkpoint writes included) it is closed with `1013` and the clear reason "cloud store unavailable", and is
  charged in full once the database is back. A Studio test gets the same 30 seconds and a message of its own. The most
  a customer can go past what they had, outage included, is now 30 seconds plus one check interval per open session.
- A customer's balance is now kept on the customer's row (`balance_fen`) and moved by every ledger entry in the same
  transaction, and the month's free seconds are summed from a covering index, so the 5-second check no longer sums a
  customer's whole ledger on the live-audio thread. Older databases are filled from their ledger when first opened.
- The page tells assistive technology which language it is in. `index.html` declares Chinese, and switching to
  English changed only the visible copy, so a screen reader went on reading English pages with Chinese pronunciation
  rules. `<html lang>` now follows the chosen language from the first render and on every switch, on the public site,
  the app and the console.
- The console's top-up dialog keeps the keyboard inside it. Tab and Shift+Tab now wrap from its last control to its
  first and back, and focus that has left the dialog is brought back in; it used to move on into the page behind.
  When the dialog closes (Escape, its Close button or a click on the dimmed area) the focus returns to the "Top up"
  button that opened it, which is also what that button now hands to the dialog, so it holds for a mouse click too.
  The dimmed area is a real button instead of a click handler on a plain `div`.
- The console's account card follows the tabs pattern keyboard and screen-reader users expect: only the selected tab
  is in the Tab order, and the arrow keys and Home/End move to a tab and select it. The arrow keys did nothing
  before. The session view's tabs in the admin Evidence workspace, which already had the keys, handle them on the
  tabs now rather than on the tab list.
- The web app honours `bargeIn: "confirm"` from the audio contract. The relay asks for it when the browser reports
  no echo cancellation, because its speech detector may then be hearing Max's own voice from the speaker; the app
  still cut Max's reply on every `hearing` status and every rider transcript, whatever the plan said, which is the
  echo loop the plan exists to stop. Under `confirm` the cut now waits for the app's own microphone to hear the
  wearer as well (three consecutive 20 ms frames, within 0.6 s before the relay's event or 0.3 s after it), the rule
  the RDK agent and the reference client already use. A reply the relay stopped itself is not held up that way: a
  `hearing` status carries `cause: "relay"` when the relay cut the answer (a guardrail, an announcement it is about
  to make, a turn the wearer typed), and the app stops at once on it, as on the fabrication guard's own `hearing`.
  A cut the microphone agrees to only after the relay has moved on just silences what is left of the reply: the
  turn's state stays as the relay's events describe it. See `docs/protocol.md` and `docs/audio/contract.md`.
- `validateAgentEvent` keeps what `session.started` says beyond its first four fields. It dropped the audio plan (so
  the app could never see `confirm`), the protocol version and the resume id, and the optional capability flags
  (`tools`, `textInput`, `imageInput`, `videoInput`) with them. They pass through now, absent when the relay does not
  send them, and a plan or version the validator cannot vouch for falls back to the audio contract's defaults.
- `createBargeInGuard` has moved from `rdk/agent/src/audio/barge-in.ts` to `shared/barge-in.ts`: the RDK agent and
  the web app share it.
- The React hooks rules now lint the SDK's `useVoiceAgent` hook too (`sdk/src/react.ts`); only `src/` was covered,
  and it needed no change. `eslint-plugin-jsx-a11y` is still not a dependency: its newest release (6.10.2) supports
  ESLint up to 9 and this repository is on 10, so adding it makes `npm ci` fail. Run anyway, installed without
  saving, over `src/**/*.tsx` it reported 13 issues: the top-up dialog's dimmed area and the Evidence workspace's
  tab list (fixed above), and eight that stand. Three are deliberate, and will need a justified disable once the
  plugin supports ESLint 10: the keyboard-scrollable code blocks in `InstallTab`, the key in `KeyReveal` (the
  by-hand fallback the copy button names when the clipboard refuses), and the project name field taking the focus
  once a template is chosen. The other five are the voice sample and recording players in `VoicesPanel`: the text
  that is spoken in them never reaches the browser, so captions for them are work on the voices API.
- The relay's two rate limiters keep a bounded table: each remembers at most 10,000 addresses, and a check costs the
  same however many have been seen. Both kept every address of the last minute and, past 10,000 entries, scanned the
  whole table on each new attempt, so an attacker rotating addresses (which IPv6 makes cheap) grew the relay's memory
  and made every unauthenticated attempt slower. The window is still a true sliding one. The trade-off is in
  `docs/security.md`: when a table is full, the address that has gone longest without an attempt is forgotten and
  starts with a fresh count, refused attempts counting as attempts. So an address that used up its allowance can buy
  it back only by staying quiet while 10,000 other addresses appear, which costs it more than it gains, one that keeps
  trying stays limited, and a newcomer is never refused because a table is full.
- A chat model or speech server that stalls no longer holds a reply open for ever on `pipeline`, `local` and
  `max-speech`. Each request to it has two deadlines: `PIPELINE_FIRST_BYTE_MS` (30 s) for the first byte of the answer,
  counted from the request, and `PIPELINE_STALL_MS` (15 s) for the silence between two bytes; `LOCAL_FIRST_BYTE_MS`
  defaults to 60 s because a local model may first have to be loaded. When one passes the request is aborted and the
  reply ends with the error the session already reports, a `status` event with state `degraded` such as "Chat model
  sent nothing for 30 seconds", so the wearer is told and the conversation's silence clock runs again. Before, the
  conversation waited on the stalled reply indefinitely: the idle check does not fire while a reply is under way, and
  neither chat nor text-to-speech had a timeout. `0` turns a deadline off, and `PIPELINE_LLM_FIRST_BYTE_MS`,
  `PIPELINE_TTS_STALL_MS` and the like set one for a stage alone.
- Loading the tools again (a Studio save) or stopping the relay cancels the knowledge embedding job that is under
  way: its requests are aborted, it makes no new one and writes nothing more to the cache, while what it had saved
  stays for the next start. Every save used to start another job and none was ever stopped, so repeated saves ran
  duplicate embedding requests, and a job from a replaced config could rewrite `vectors.bin` after the newer one had.
- The knowledge base stops reading a folder once it has 500 files that will load, instead of walking the whole tree
  and discarding the rest afterwards, and takes the first 5,000 entries of any one folder in name order. A file too
  large to load takes no place, the first file that does not fit in the 20 MiB ends the walk, and the log names what
  was left out. Before, a large folder was scanned to its end on every start, files that could not load used up places
  under the 500, and a folder of many thousands of entries was read whole.
- Tool output is capped at 16 KiB of UTF-8, with the `…[truncated]` marker inside the cap and never cut in the
  middle of a character. The cap counted 16,384 UTF-16 code units and then put the marker outside it, so ASCII output
  went past 16 KiB and Chinese or emoji output could be about three times larger.
- A dropped connection can be resumed on every backend a software assistant uses. The keyless demo and Doubao used to
  take the resume id and then start a fresh conversation. The demo now keeps what was said for the next reconnect and
  does not greet again. Doubao gets the earlier turns as its dialog context when the session starts (complete
  question-and-answer pairs, the last 20) and is told in its system role to carry on without greeting again, and it
  records the turns of a software assistant as they are said. `docs/conversations.md` and `docs/backends.md` say how
  each backend does it.
- Every `hearing` status the relay sends for a cut of its own carries `cause: "relay"`: on the live backends a tool
  result it is about to report, a guardrail stop and a typed turn; on Doubao a location answer, a device result, the
  navigation fabrication guard's clear and a turn prompt. The ones for the wearer's voice carry none.
- The RDK agent and the reference device client stop a reply at once on a `hearing` with `cause: "relay"`, as the web
  app does. Under `bargeIn: "confirm"` they used to wait for their own microphone even when nobody spoke, so a
  guardrail-stopped reply played on.
- The RDK agent reports its real build and link in `session.start`: `gitCommit` from the `.rdk-release-sha` that
  `deploy.sh` stamps into the release, `appVersion` (`max-rdk@<version>`), and `networkType` from the interface of the
  default route (`wifi`, `ethernet`, `cellular` or `unknown`) instead of always `wifi`. `MAX_TESTER_ID`,
  `MAX_TESTING_RUN_ID` and the other `MAX_TESTER_*`/`MAX_TESTING_*` variables in `/etc/max/agent.env` add the QA
  attribution the phones send. See `rdk/README.md`.
- An RDK activation that succeeds keeps the previous release it moved aside and the newest failed release, and removes
  older `/opt/max.previous-*` and `/opt/max.failed-*` trees (exact canonical names only, never a symlink). Each
  activation used to leave one more whole tree, with its own `node_modules`, until the board's storage filled. A
  rolled-back activation removes none.
- `npm run pack:sdk` installs the tarball it packed into an empty project, imports `max-voice-agent`,
  `max-voice-agent/react` and `max-voice-agent/widget` by name and type-checks a consumer of all three, so a broken
  `exports` path, a missing chunk or a missing `.d.ts` fails before publishing. Maintainers publish the tarball the
  release workflow attached to the draft, not a local build (`sdk/README.md`).
- Pushing a release tag runs every job of the cross-platform CI (browsers, speech server, both container images,
  Android, iOS and the device client) before the draft is made; it used to run only `npm run check`.
- CI builds the relay's own Docker image and starts it: it must come up healthy and ready, as the unprivileged user,
  and serve the SDK. Its base image is pinned by digest (`node:22.23.5-slim@sha256:…`), as the speech server's are.
- `npm run check:protocol` also fails when `protocol/agent-events.schema.json` and the event types in
  `shared/agent.ts` disagree, which it could not see before. The schema gains the fields that had drifted: the QA,
  build, voice and ride fields of `session.start`, the audio metrics of `testing.metric` and `metric`, and the newer
  fields of `weather`, `ride.context` and `session.memory`. `hazard.report` names `handoverMs`, as the relay reads it,
  where the schema said `latencyMs`.
- `npm run check` type-checks the operational scripts in `scripts/` (`check:scripts`), which no check covered.
- GitLab CI also runs `npm audit` and the device-client tests. Its runner has no browsers, Docker or uv, so the browser
  tests, the speech server and the container images stay GitHub-only; `.gitlab-ci.yml` says so.
- The iOS and Android apps **resume a conversation after a dropped link**. Each kept only the first conversation of a
  hands-free session, so a reconnect started a fresh one: Max greeted again and had forgotten what was said. Both now
  keep the `resume` id the relay sends in `session.started` and send it back in every later `session.start` of the same
  hands-free session, as the web SDK does (`docs/protocol.md`, Resuming), the restart a settings change makes
  included. The id is forgotten when hands-free ends, by the rider or on a final close (4001, 4003, 1008), so the next
  session is a new conversation; on Android a crash incident's reconnects after a 4001 start a new one too. Relays
  older than resumption send no id and get none back.
- Both apps act on `session.ended` and `agent.changed`, which they used to drop. `session.ended` ends hands-free at
  once, as the idle close does, and the status under diagnostics says why the relay ended the conversation (the
  assistant finished it, the rider stayed silent, or the maximum duration was reached); a reason the app does not know
  is still an end, worded generally, and the relay's own text is never shown. On Android it is not final while a crash
  incident is open, like a bare 4001. `agent.changed` records the active agent, names it on the status line and lists
  it under diagnostics.
- iOS **answers device commands it cannot carry out** instead of dropping them. The relay counts a command with no
  answer as a failure after 8 seconds, so an action the app had never heard of (a newer relay's `camera.look`, for
  one) left the rider waiting, and a malformed one could run as something else: `torch.set` without `on` switched
  the torch off, and `camera.record` without `start` stopped a recording. Both are now answered at once with
  `unsupported`: `action.unknown` for the first, `action.invalid` for the second. Android answered `action.invalid`
  for both, and only once the phone was unlocked and an activity attached; it now tells them apart and answers
  whatever the lock state. A command whose id the relay would refuse is not answered on either.
- Both apps **warn when the relay speaks a newer protocol** than they do (`session.started.protocol` above their
  version 1), as the web SDK's `protocol_mismatch` does: once per hands-free session on the status line, and for the
  rest of the session under diagnostics. Before, a newer relay's unknown events were ignored without a word.

## 2026-11-25 — Fixes from a gap review

- Max Cloud's database syncs every change to disk before the relay goes on (`synchronous = FULL`). It used the
  `NORMAL` setting that is usual with a write-ahead log, which could lose a top-up the relay had already credited
  when the operating system crashed or the power failed.
- `npm run cloud:backup -- <file>` writes a consistent copy of Max Cloud's database while the relay keeps running
  (SQLite's `VACUUM INTO`), and never over an existing file. Copying the files of the live database by hand could catch
  it half written, or leave out the newest top-ups. How to back up and restore is in `docs/cloud.md`.
- A top-up whose payment notification never arrived is credited all the same: the relay asks each payment provider
  every minute about the orders that are still unpaid, twenty at a time and pending ones first, credits what the
  provider confirms and closes expired ones, and goes on asking about a closed order for 24 hours after it expired,
  so a query that failed at expiry is not the last word. A closed order is asked about again at most every 15 minutes,
  the most recently expired and the longest unasked first. Until now a pending order was only asked about while the
  customer kept the top-up dialog open. The sweep shares the console's limit of one provider query per order every 3
  seconds, and stops with the relay.
- `npm run cloud:settle -- <order id>` settles one top-up order by hand: it asks the order's payment provider whether
  the order was paid, whatever the order's age, and credits it as a notification would have been, so it is safe to run
  twice and a notification that arrives later changes nothing. It is for orders the sweep has stopped asking about
  (closed as unpaid more than a day after they expired) that the provider's records show as paid, and it refuses an
  id the relay has no order for and an order whose provider is not configured. `npm run cloud:credit` would pay such
  an order twice: it is for payments with no order at all.
- The Max Cloud operator commands (`cloud:backup`, `cloud:credit`, `cloud:reencrypt`, `cloud:settle`) read `.env` in
  the app directory as the relay does, with variables set in the shell taking precedence. They used to see only the
  shell's environment, so with the relay's settings in `.env` they opened (or created) a database under
  `~/.max-relay` instead of the relay's `STUDIO_DIR`, and saw no payment provider.
- A Max Cloud session booked in several ledger entries is charged for once: its cost is rounded up to the whole fen
  for the session as a whole, so a later entry charges only what the earlier ones left unpaid. Each entry used to be
  rounded up on its own, which could cost an extra fen. Every entry, and the session's free seconds, belong to the
  month of the first entry.
- Deleting a Max Cloud project removes it and its conversations in one transaction. A failure in between used to leave
  the project deleted with its conversations lingering, and a retry answered 404.
- "Max，大声一点" and "小声一点" now work on the RDK X5 helmet. The relay sends `volume.set` with a direction, but the
  agent on the board accepted only an absolute level, so every spoken volume change failed there. The agent now reads
  the ALSA playback level and steps it across seven levels, and never below one seventh of the range: quieter must
  not silence Max or a spoken hazard warning. Not yet checked on a board: how large a step sounds and how quiet the
  lowest level is.
- "看看我刚拍的照片" and "刚才录的视频里有什么" now work on Android as well as iOS. The relay sent `gallery.describe`
  to iOS sessions only, although the Android app already implemented it.
- The RDK agent and the reference device client stop reconnecting when the relay closes with 4003 (voice minutes used
  up) or 1008 (credentials refused), as the close-code table in `docs/protocol.md` says. Both used to treat them as
  ordinary drops and retry every 30 seconds. The agent logs the cause, quoting the relay's own close reason, shows it
  on its HUD and stays up; the reference client logs the cause the same way and exits. Neither can fetch a new token,
  so neither retries with fresh credentials; the reference client, refused as a Max Cloud project that is not ready,
  needs starting again once the project's model key has been added.
- A `usage.json` that cannot be read, or is not a usage file, is no longer silently started over from empty, which
  wrote an empty ledger over the billing history and gave everybody their monthly allowance again. The relay moves it
  aside as `usage.json.corrupt-<time>`, logs an error and answers `503` at `/ready` with `usage-storage-unavailable`.
  That stays so across restarts for as long as the kept copy sits beside `usage.json`, and meanwhile the relay counts
  in memory only and saves nothing. With `USAGE_MONTHLY_MINUTES` set, no new voice session is taken either: every
  `/agent` upgrade is refused (HTTP 503), Max Cloud project sessions included, and so is a phone call once its audio
  reaches the relay, because the allowance would start again from zero at every restart. Without it, sessions and
  calls go on being admitted. To recover, put a good `usage.json` back or delete the kept copy, then start the relay
  again. If the file cannot be moved aside, nothing is written to it. See `docs/usage-and-billing.md`.
- `/ready` reports campaign storage problems as `campaigns-storage-unavailable`: a `CAMPAIGNS_FILE` or journal that
  could not be read at startup, or that could not be written twice in a row. One failed write is still only logged.
- The Amap map proxy (`/_AMapService`) is rate-limited per client address (`AMAP_PROXY_PER_MINUTE`, 600 by default, in
  a bucket of its own) and reads at most 8 MiB of an answer (more is a `502`). A request with no `Referer` is still
  served: the relay's own pages are sent with `Referrer-Policy: no-referrer`, so that is what the real map sends. See
  `docs/configuration.md`.
- The iOS and Android apps stop reconnecting when the relay closes with 4003 (voice minutes used up) or 1008
  (credentials refused), like the RDK agent above. Only the idle close (4001) was final there, so both codes went
  round the reconnect loop: the relay accepted and refused each new connection again, about once a second, until the
  rider stopped hands-free or the phone hit the relay's connection limit. Hands-free now ends at once. After 4003 the
  screen says the minutes are used up; after 1008 it says the sign-in expired and opens the account settings, where a
  new sign-in restarts hands-free. Neither app can fetch a new token, so nothing is retried.
- A hands-free session that ends in an error now says why on the idle screen of the iOS and Android apps, in the line
  that otherwise says how to start. The reason used to be visible only under 设置 → 诊断.
- The Android app's startup is now covered by a test that runs on the JVM, so CI needs no emulator: it opens
  `MainActivity`, builds the view model and lays out the idle HUD with Robolectric. Nothing did this before, so the
  crash on every launch fixed the day before (a collector stopped the camera before it was built) showed only on a
  device. The test runs on an Android 15 runtime with animations off, so the animated HUD is not covered.
- `npm run setup` run a second time keeps what it does not ask about. It used to write a new `assistant.config.json`
  from its answers alone, so `instructions`, `greeting`, `toolsModule`, tools and every other key were lost. Its
  questions now start from the current values (`-` removes the maker, accent colour or extra wake names), a new device
  starts from that device's template, equaliser and voice display, and it refuses to touch a config it cannot read.
- Getting started no longer suggests `npx serve .` in the checkout: `serve` sends any file in the folder it serves,
  `.env` with its API keys included, and listens on every network interface. The test page goes in an empty folder,
  served on `127.0.0.1` only.
- `deploy-lightsail.command` installs the deployed commit's own packages (`npm ci` in the archived copy) instead of
  building with the checkout's `node_modules`, which could belong to another commit. After an automatic rollback it
  waits until `/ready` reports the release that was serving before, with no issues, and says whether it did; when the
  rollback itself fails it no longer reports the previous release as back. With `TESTING_GATE_URL` set it runs the
  live-agent release gate for the commit first and deploys nothing unless it passes.
- `npm run test:release-gate` refuses to decide without a candidate build. Without one it passed whatever build the
  QA relay reported; it now also takes `GITHUB_SHA` in GitHub Actions, as it took `CI_COMMIT_SHA` in GitLab.
- An RDK deploy that changes `rdk/aec` compiles `max-aec` on the board from the new sources, and stops if that fails.
  It used to carry the old binary forward whatever the release changed, so a reviewed echo-cancellation fix never
  reached the helmet. The board needs `g++`, `pkg-config`, `libwebrtc-audio-processing-dev` and `libasound2-dev`.
- `npm run test:browser` runs the web SDK in Chromium, Firefox and WebKit with Playwright, as a page embeds it: the
  relay on the demo backend, the example shop, the one-line script tag and the `data-relay` auto-mount, a fake
  microphone whose audio must reach the relay, and a relay, a webhook and a page tool. The test relay keeps its files in
  a temporary folder and writes no QA history. CI runs it as its own job; GitLab CI does not yet.

## 2026-11-22 — WebRTC transport, noise suppression, pictures, Telnyx, recording, guardrails, background tools and a larger knowledge base

- Web clients can send audio over WebRTC instead of the WebSocket: `WEBRTC=on` on the relay, `transport: "webrtc"`
  in the SDK (`transport="webrtc"` on the widget). Audio travels over UDP as Opus, so a lost packet is concealed
  instead of stalling the agent's voice, which is what a WebSocket does on a poor mobile network. The session is the
  same `/agent` session: tokens, limits, tools, handoff, resume and every voice backend work unchanged.
- A page that asks for WebRTC falls back to the WebSocket by itself where it cannot be used (the relay has it off, or
  the network blocks UDP) and emits a `webrtc_unavailable` warning. `agent.transport` says which one a session got.
- The relay needs a UDP port range open (`WEBRTC_UDP_PORTS`) and, behind NAT, its public address (`WEBRTC_PUBLIC_IP`).
  It contacts no STUN or TURN server unless you name one. See [WebRTC transport](docs/webrtc.md).
- Two new optional dependencies, `werift` and `opusscript` (JavaScript and WebAssembly, nothing to compile). A relay
  with WebRTC off never loads them.
- Tested with Chrome through the built SDK and with real peer connections in the test suite. Not yet tested: Firefox,
  Safari, a lossy mobile network, TURN. The native iOS and Android clients keep the WebSocket.

### Noise and turn-taking

- `NOISE_SUPPRESSION=phone` (or `on`) makes the relay remove steady background noise from microphone audio before any
  backend hears it, with RNNoise. It is meant for phone calls and devices, where no browser cleans the audio first.
  One new optional dependency, `@jitsi/rnnoise-wasm`. See [configuration](docs/configuration.md#noise-suppression).
- OpenAI Realtime: `OPENAI_TURN_EAGERNESS` for semantic turn detection, `OPENAI_VAD_THRESHOLD`,
  `OPENAI_VAD_SILENCE_MS` and `OPENAI_VAD_PREFIX_MS` for server VAD, and `OPENAI_NOISE_REDUCTION`. Gemini Live:
  `GEMINI_START_SENSITIVITY`, `GEMINI_END_SENSITIVITY`, `GEMINI_VAD_SILENCE_MS` and `GEMINI_VAD_PREFIX_MS`. A value
  the relay cannot use is reported at startup. These were checked against the vendors' documentation, not their
  servers. See [voice backends](docs/backends.md).

### Images

- A user can show the assistant a picture during a conversation, with or without words: a screenshot, a photo. The
  conversation's own model sees it; this is separate from the helmet's camera, which goes to a vision service. Without
  words the picture joins the conversation silently and the model sees it with the user's next turn.
- Protocol: a new client event `image.input` (`image` base64, `mimeType` `image/jpeg` or `image/png`, optional `text`)
  and a new capability `imageInput`. The relay checks that the bytes are a real JPEG or PNG, allows 240,000 base64
  characters, one picture a second and 50 a connection (a reconnect starts a new count), and answers an invalid or refused picture with an `error` event.
  See [the protocol](docs/protocol.md#imageinput).
- Web SDK: `agent.sendImage(source, { text, maxSide })` takes a file, a canvas, an image, a `<video>` frame, an
  `ImageBitmap` or a data URL, scales it to 1024 pixels on the longer side and encodes JPEG small enough for the limit.
  It works over the WebSocket and WebRTC. `useVoiceAgent` returns it too.
- The widget has a picture button with the new `image-input` attribute, shown only where the relay's model takes
  pictures. What is typed in the text box goes with the picture as its question, and the picture appears in the
  transcript. `el.sendImage(source)` does the same from code, and `voice-agent:image` says whether it was sent.
  Tested in Chrome against a local model that can see (`gemma3:4b`).
- Backends: OpenAI Realtime (unless the model is a preview model) and Gemini Live. The pipeline, local and Max Speech
  backends need a chat model that can see pictures and a new setting, `PIPELINE_LLM_IMAGES=on` or `LOCAL_LLM_IMAGES=on`
  (off by default, because the relay cannot tell). Grok and local realtime servers take none. See
  [voice backends](docs/backends.md#pictures).
- Pictures go to the model's vendor. The relay does not write picture bytes to conversation records, logs, traces,
  resume state or memory; they only note that a picture was shown.
- Run for real against Ollama on the local backend with `gemma3:4b`. The OpenAI and Gemini paths were built to the
  vendors' documentation and not run against their servers. Not tested in a browser: the SDK's canvas encoding.

### Phone calls

- `POST /v1/campaigns` calls a list of numbers: up to 5,000 numbers, a limit on calls at once, retries for busy and
  unanswered calls, and calling hours in a time zone you name. `GET /v1/campaigns/:id` shows what became of each call.
  Campaigns live in memory unless `CAMPAIGNS_FILE` is set. The relay now also gives the carrier a status callback
  (`/telephony/twilio/status`, `/telephony/telnyx/status`) for calls placed this way. Tested against stand-ins for
  Twilio and Telnyx, not on real calls. See [calling a list of numbers](docs/telephony.md#calling-a-list-of-numbers).
- A campaign writes each call to a journal on disk before it places it, so a number is not dialled again after a
  crash, and places nothing while it cannot write. It stops placing when the relay shuts down, counts calls that are
  still ringing against `TELEPHONY_MAX_CALLS`, does not call one number for two campaigns at once, and stops itself
  with a `stoppedReason` when five calls in a row cannot be placed. `startAt` needs its offset.
- Warm transfers on Twilio: with `TELEPHONY_WARM_TRANSFER=on` the person who picks up a transfer hears a summary the
  assistant wrote, and a caller whose transfer nobody answers comes back to the assistant, which carries on the same
  conversation. `confirm` also asks the person to press a key, so an answering machine cannot take the call. Tested
  against a stand-in for Twilio, not on a real call. See [warm transfers](docs/telephony.md#warm-transfers).
- Telnyx is a second carrier beside Twilio: set `TELNYX_WEBHOOK_SECRET` and `TELNYX_PUBLIC_KEY`, and point a TeXML
  application at `/telephony/telnyx/voice?key=<secret>`. Inbound calls, transfers, keypad input and outbound calls work as on
  Twilio. Answering-machine detection does not yet. Both carriers can be set up at once, and `POST /v1/calls` takes
  a `carrier` field. See [phone calls](docs/telephony.md#telnyx).
- Telnyx's media streams are checked against your account's public key, and audio frames that arrive out of order
  are put back in order.
- Written to Telnyx's documentation and tested against a stand-in that speaks the documented messages. Not yet run on
  a real Telnyx call.

### Versions and A/B tests

- `version` in the assistant config is a label that every conversation record carries as `session.version`.
- `variants` runs two to eight versions of the assistant side by side: each replaces a few config keys (instructions,
  greeting, persona, conversation settings, guardrails, agents) and takes a share of conversations by `weight`. The
  same user gets the same variant every time, the record names it as `session.variant`, and `GET /v1/variants` counts
  conversations, length, end reasons, analysis success and sentiment for each. Its `comparison` says whether each
  variant's success rate differs from the first variant's by more than chance (Fisher's exact test). See [versions and A/B tests](docs/conversations.md#versions-and-ab-tests).
- A summary of older turns. With `conversation.memorySummary` a chat model folds the turns that leave a user's
  window of 24 remembered turns into a short text, which the assistant is given with the latest turns. Written when
  a conversation ends and during long ones; deleted with the rest when a user is forgotten. See
  [a summary of older turns](docs/conversations.md#a-summary-of-older-turns).
- Flows: a step at the start of a conversation. `main`'s `onStart` is done by the relay before the model is
  connected: a tool call, values kept from its answer, a move to the agent that fits, and a sentence said after the
  greeting. See [at the start of a conversation](docs/conversations.md#at-the-start-of-a-conversation).
- The relay's own turn detector in front of OpenAI Realtime, Gemini Live and Grok (`TURN_DETECTOR=max-speech`). A
  Max Speech server hears where the user's speech begins and judges, from how the last words sounded, whether they
  have finished or are only pausing; the backend is told where each turn begins and ends and detects nothing itself.
  A conversation falls back to the backend's own detection when the detector is not there.
- The turn detector, after review: a conversation gives its place on the Max Speech server back when the backend
  drops its connection (it used to keep it, and a Mac's four places ran out after four such drops); a reply asked for
  a moment before the user spoke again is cancelled as it begins; something typed is a turn of its own on Gemini,
  which otherwise never answered it; a detector that hangs is found out by a ping and given up after 15 seconds; a
  turn nobody ends is ended after 36 seconds; speech the detector's transcriber made nothing of is still answered.
  Max Speech says why each turn ended (`reason` on `transcript.final`). `MAX_SPEECH_API_KEY` is no longer sent to a
  detector at an address of its own.
- Live video. A user can show the assistant their camera or their screen while they talk: the web SDK's `startVideo`
  sends a frame a second (`video.frame`, a new protocol event), the relay keeps the newest only, and the model sees it
  with the user's next turn (on Gemini Live, as it arrives). The widget has camera and screen buttons with a preview
  (`video-input`), the React hook `startVideo`, `stopVideo` and `video`. It works wherever pictures do
  (`capabilities.videoInput`).
- Live video in the iOS and Android clients. Where the session takes video, the typing field has a camera button: the
  assistant is sent what the phone's camera shows, a frame a second (768 pixels on the longer side), with a small
  preview and a control for the front or the back camera. The camera goes off with the conversation, with a lost
  connection and when the app leaves the screen, and like the field it is not turned on while the bike is moving.
  Built and unit-tested on both; the camera itself has not been run on a phone yet.
- Max Cloud: flows for projects. A Flow tab in the Studio holds the relay's flow builder: several agents with their
  own instructions and tools, handovers along the arrows drawn, values, and what a step does by rule, with the
  project's webhook tools as the only tools.
- iOS and Android: a picture for the assistant. When the backend takes pictures, the typing field has a button
  that opens the system photo picker and sends the photo as `image.input`, upright, scaled and small enough for the
  relay, with what is typed as one turn.
- How long each answer took to begin, kept with the conversation. An agent line that answered the user carries
  `answerMs` (the end of the user's turn to the first sound of the answer) in the conversation webhook and the
  conversation log, on the relay's own assistant and on Max Cloud projects. The Max Cloud console shows it on each
  answer, as a median per conversation, and as a median over the conversations listed.
- The latency the relay reports (`metric.latencyMs`, and `answerMs` above) is counted from when the user's turn
  ended, where the backend or the relay's turn detector says so, and no longer only from when their words were
  final. On OpenAI Realtime and Grok the words often arrive after the answer is ready, and the number used to read
  close to zero; it is now the wait the user had. Expect it to be larger than before on those backends.
- The latency is told once for a turn of the user's. A second reply to the same turn, which follows a tool call,
  used to send a `metric` of its own that counted the tool's time as waiting.
- An upstream connection that comes up and is lost again within two seconds counts as a failed try. The relay used
  to start counting anew after every connection that was made, so a backend (or a turn detector) that dropped
  every connection at once was reconnected to for as long as the client stayed.
- Relay turn detector on OpenAI Realtime and Grok: a turn that ended while the reply before it was waiting for a
  tool is answered when the session gives that tool up, and no longer a turn late; a turn a guardrail refused is not
  answered after the reply it cut.
- Max Cloud: a relay that is stopped waits for its projects' conversations to end (and cuts a socket that does not
  close) before it settles their analyses, so a client slow to close no longer loses its conversation's webhook.
  In the conversation history an answer's time stays with the answer when the relay speaks a line of its own while
  it is under way. The analysis form in the console stays open while a field behind the switch is put right.
- Max Cloud: conversation analysis for projects. A project can have each conversation analysed when it ends: a
  summary, how the visitor felt, a pass or fail against the owner's own rule, and fields to find in what was said.
  The result is shown with the conversation in the console and sent with it to the project's server. It runs on the
  project's own vendor with its own model key, or on one model the operator names
  (`CLOUD_ANALYSIS_LLM_BASE_URL`). The cloud database gains a column by itself. Run for real with a local model;
  the vendor endpoints are built to their documentation. See
  [who pays for an analysis](docs/cloud.md#who-pays-for-an-analysis).
- Project analysis, after review: a relay that stops while a conversation is being analysed still sends it to the
  project's server (two seconds for the analysis, then without one, with the reason); at most 4 analyses of one
  project run at once; the console says so when the operator's model does the analysing, and a project's key is not
  read for it; the choices of a field shown in the console are always the ones that will be saved; a field left
  unfinished is shown with what is wrong with it even with analysis switched off; a field cannot be named
  `__proto__`; an answer with nothing that was asked for counts as no analysis.
- Conversation analysis asks a model server again without JSON mode when it refuses `response_format` (HTTP 400).
- Max Cloud: a conversation webhook per project. Each conversation is POSTed to the project's own server when it
  ends, signed with the project's signing secret, with three more tries when it fails, a test request in the
  console and the outcome of the last delivery. See [the Studio](docs/cloud.md#the-studio).
- The start of a conversation, after review: the start has ten seconds in all and does not wait longer for a tool;
  a user who types first is shown its sentence; a resumed conversation keeps what the start found out; a value
  keeps the joiners of emoji and of Persian, Arabic and Indic words; the builder says which of the two things Start
  does a problem is with, and knows that one name is one value.
- Values in flows, after review: a `next` branch does not lead to an agent that has to be told something first; a
  value cannot be called `channel`, `agent` or `values`, is kept as one clean line, and is either asked of the user
  or kept from a tool; `{{…}}` around what is no name is refused; a `number` is no identifier.
- Values in flows. An agent's `collect` names what the assistant has to get from the user before it hands the
  conversation over (the handover is refused until it has); `onEnter.save` keeps parts of a tool's answer;
  `{{name}}` fills a step's sentence and arguments, and a branch can test a value. See
  [flows](docs/conversations.md#flows).
- Flow steps, after review: an `onEnter` sentence is said before its tool is called (on the cascaded backends), not
  after; a tool that ran is told to the model even when the user talked over the reply; a second handover in the
  same reply gives up the first agent's `onEnter`; background tools, `end_session` and `transfer_to_agent` are
  refused; the builder keeps `02134` and `1.50` as text.
- Flow steps the relay does itself. An agent's new `onEnter` says a sentence in your words, calls a tool with fixed
  arguments and moves the conversation on by what the tool answered (`is`, `in`, `above`, `below`, `exists`,
  `failed`), with no model deciding any of it. On the cascaded backends the sentence is spoken as written. The
  flow builder edits it and draws the branches as dashed arrows. See
  [Flows](docs/conversations.md#flows).
- MCP servers that are programs, after review: a server none of whose tools can be used is stopped and not started
  again every few minutes; a program is not left running when it is stopped while starting; an answer written just
  before a program exits is read; the program is stopped with whatever it started; its log lines are limited.
  Going back to an earlier config no longer changes `toolsModule` or `mcpServers`.
- Rules for what tools return, after review: the judge is no longer shown a tool's description beside its result,
  nor told to let a result pass when in doubt; a verdict must be a whole number; a misspelled key such as
  `resultRule` stops every tool like any other mistake in the rules for tools; invisible Unicode "tag" characters
  are taken out of a checked result; checks stop when the conversation ends.
- MCP servers that are programs: an `mcpServers` entry with a `command` (and `args`, `env`, `cwd`) in place of a
  `url` is started by the relay and spoken to over its standard input and output. The program gets a small
  environment, not the relay's keys, is started again when it stops, and is stopped with the relay. Only the config
  file can name a command. See [MCP servers the relay runs itself](docs/tools.md#mcp-servers-the-relay-runs-itself).
- Flows. An agent's new `handoffs` key lists the agents it may hand over to, each with a condition, so the agents
  become steps a conversation moves through along the arrows you draw. The relay refuses a handover along no arrow
  and tells the model where the conversation can go. Admin → Flow is a canvas for the same thing: add steps, drag
  them, draw arrows, write conditions, tick each step's tools, save. Agents without `handoffs` behave as before. The
  builder points out a step that no arrow leads to.
  See [flows](docs/conversations.md#flows).
- The relay keeps the last 50 assistant configs that were live: each save from the Studio, each restore, and a file
  edited by hand when the relay next starts. Admin → Studio → History lists them with who made each live and which
  keys changed, and restores one. The same is available over HTTP with an admin's token
  (`/auth/admin/studio/history`). A restore says which keys need a restart of the relay (tools, analysis, privacy,
  variants on or off). See
  [going back to an earlier config](docs/conversations.md#going-back-to-an-earlier-config).

### Guardrails

- `guardrails` in the assistant config: `blockedTerms` the assistant never says, `rules` for the assistant and
  `userRules` for users, judged by a chat model (`GUARDRAILS_LLM_*`, or the analysis model). The relay stops the
  assistant, says your `say` line instead, and ends the conversation if `endConversation` is set.
- A blocked term never reaches a caption or the record, and on the cascaded backends its sentence is not spoken. Rules
  are judged while the assistant speaks, so they cut an answer short rather than prevent it. The conversation record
  lists what was found. See [guardrails](docs/conversations.md#guardrails).
- `guardrails.toolRules` are rules for what the assistant does: a chat model reads each tool call before the tool
  runs, and a call that breaks a rule is not run. `checkedTools` limits the check to the tools you name. A call that
  cannot be judged is not run either.
- `guardrails.resultRules` are rules for what a tool returns: a chat model reads each result before the assistant
  does, and a result that breaks a rule (a page that carries instructions for the assistant, say) is withheld.
  `checkedResults` limits the check to the tools you name. A result that cannot be judged is withheld too. Tried
  with a local 8B model as assistant and judge: an injected page was withheld three times of three, and obeyed three
  times of three without the rule.
- `guardrails.hold` has the judge read every sentence before it is spoken or shown, on the pipeline, local and Max
  Speech backends: an answer that breaks a rule is stopped at that sentence and nobody hears or sees it. It adds one
  check to the wait for the first words (about 0.27 s with a local 8B model).

### Recording

- `CONVERSATION_RECORDING=phone` (or `on`) with `CONVERSATION_RECORDING_DIR` records each conversation's audio as a
  stereo WAV file, the user on the left channel and the assistant on the right. Off by default. The assistant's
  channel holds what was heard: speech the user interrupted before it was played is left out.
- The conversation record names the file in `recording`. With the relay's token, `GET /v1/recordings` lists the
  recordings, and `GET` and `DELETE /v1/recordings/<file>` fetch and remove one. `CONVERSATION_RECORDING_KEEP_DAYS`
  deletes old recordings.
- Redaction does not apply to audio, and the relay does not announce the recording to callers. See
  [recording the audio](docs/conversations.md#recording-the-audio).

### Max Cloud traces

- A Max Cloud project can name its own OpenTelemetry collector (Langfuse, Honeycomb, Grafana Tempo, Datadog: anything
  that takes OTLP/HTTP), and its conversations are exported there, one trace each with a span per turn and per tool
  call. The collector's headers are a stored, encrypted, write-only secret; what was said is sent only if the owner
  turns it on; the address must be public https, by the rules of a tool call. "Send test trace" in the Conversations
  tab checks it. A collector that is down costs the project its traces and nothing else. The relay operator's own
  tracing still does not include projects' conversations. See [Traces](docs/cloud.md#traces).
- Requests to a customer's address (a project's tools, its conversation webhook, its collector) no longer wait for
  ever on a server that answers "101 Switching Protocols" or closes the connection without an answer: both are a
  failure at once. The trace exporter keeps its 10-second limit itself, whatever the request does.

### Tools and knowledge

- Background tools. A tool marked `"background": true` does not hold the conversation up: the assistant says the work
  has started, carries on, and reports the result when it comes. It works for webhook and code tools, for tools the
  page runs (`background: true` in `defineClientTool`, or in `session.start.tools`), and for tools of an MCP server
  (`backgroundTools`). Up to four at once in a conversation. A background webhook or MCP tool may take up to 10
  minutes, and one in the page two. See [tools](docs/tools.md#background-tools).
- The knowledge base takes up to 100,000 passages with embeddings (it was 5,000), set with `KNOWLEDGE_MAX_PASSAGES`.
  Embeddings are cached on disk (`KNOWLEDGE_EMBEDDINGS_CACHE`), so a restart embeds nothing again and an edited file
  embeds only its changed passages. Embedding retries after a rate limit or a server error, and an interrupted start
  resumes. The cache holds vectors and hashes, never the text. Search results are the same as before.

## 2026-11-22 — Phone calls, MCP, knowledge, multiple agents and conversation records

We compared Max with the leading voice-agent platforms and built what was missing.
[How Max compares](docs/comparison.md) lists every capability, and what is still not built.

### Phone calls

- The assistant answers and places phone calls through Twilio, on any voice backend. Callers can interrupt it, press
  keypad digits, be transferred to a person on a list you set, and the assistant hangs up when the call is done.
  `POST /v1/calls` places a call and can leave a voicemail message when a machine answers.
  See [phone calls](docs/telephony.md).

### Tools and knowledge

- Remote MCP servers: list them under `mcpServers` and their tools become the assistant's tools. A server that is down
  when the relay starts is tried again without a restart.
- A built-in knowledge base: point `knowledge` at your Markdown, text, HTML, JSON or CSV files and the assistant
  searches them before answering. Search is by keyword, and with `KNOWLEDGE_EMBEDDINGS_MODEL` set it is also by
  meaning, through any OpenAI-compatible embeddings endpoint, hosted or local. See [tools](docs/tools.md).

### Conversations

- The assistant can check in on a silent user, end a conversation that is finished (`end_session`), and stop at a time
  limit. Clients get a `session.ended` event with the reason.
- Several agents in one assistant: each has its own instructions and tools, and the conversation is handed over
  without the user repeating themselves. Clients get an `agent.changed` event.
- A dropped connection no longer loses the conversation of a `"device": "app"` assistant. A client that reconnects
  within 10 minutes carries on where it stopped, and so does the relay when its own connection to the voice model
  drops.
- With `conversation.rememberUsers`, a user your backend names in a session token is remembered between
  conversations: the assistant starts the next one knowing what was said in the last. `GET` and `DELETE
/v1/users/:userId/memory` let your backend look at or forget one user.
- Memory between conversations no longer fills up with the pieces of one reply: a reply that arrives as it is written
  is stored as one turn. This also fixes recall for people signed in to the relay's own accounts.
- After each conversation the relay can write a summary, judge whether it succeeded, extract the fields you name, and
  send the record to a webhook or a log file, with emails, phone numbers, card numbers and other personal data
  removed first. See [running a conversation](docs/conversations.md).
- OpenTelemetry traces: a span for each session, turn and tool call, to any collector that accepts OTLP over HTTP.
- Admin → Studio keeps `conversation`, `agents`, `analysis`, `privacy`, `knowledge` and `mcpServers` when it saves.
- With a small local chat model, a reply that promises a lookup ("Let me check.") and then calls no tool is asked
  again, so the user gets the answer.

### Testing

- `npm run agent:test` runs scripted and simulated conversations against a relay and checks tool calls, replies and
  an LLM judge's verdict, with pass rates over repeated runs and a JSON report for CI.
  See [testing your agent](docs/testing-agents.md).

### Web SDK

- New `ended` and `agentchange` events, and an `agent` property. Reconnects carry the conversation on. These are part
  of 0.2.0, which is not yet on npm.

### Protocol

- `session.start` and `session.started` have an optional `resume` field, and there are two new relay events,
  `session.ended` and `agent.changed`. Older clients ignore them. The protocol version is still 1.

## 2026-11-22 — Reliability, security and billing fixes across the kit

A review of the whole project turned up gaps in billing, security, the SDK's failure handling and release hygiene.
This release closes them.

### Max Cloud

- A session whose booking fails (a busy or full database) is no longer lost: it is kept and retried every 15 seconds
  and at startup, and can never be charged twice.
- A session that another relay booked early as abandoned while it was still running has the rest booked when it
  closes, as a second ledger entry.
- Billing starts when the voice backend is ready, pauses while the relay reconnects to it, and stops when the socket
  closes. Connect time, failed starts and upstream outages are no longer billed.
- Checkpoints, balance checks and key-rotation checks run every 5 seconds instead of 15.
- A relay no longer books the running sessions of another relay process on the same database; sessions left by a
  stopped process are booked up to their last checkpoint about a minute later.
- Projects can set a monthly minutes limit (Studio → Settings). Embed tokens open one session each, and a visitor
  address can hold at most 2 embed sessions.
- `CLOUD_SECRET_KEY` can be rotated: set the old key as `CLOUD_SECRET_KEY_PREVIOUS`, run `npm run cloud:reencrypt`,
  then remove it. `/ready` reports a key that cannot read the stored secrets, and warns about any secret no key
  can read. See [docs/cloud.md](docs/cloud.md).

### Relay

- Login session tokens are stored only as SHA-256 hashes. An existing accounts file is converted on first start and
  logins survive; rolling back to an older relay signs everyone out.
- Failed logins back off per account name and address (after 5 failures: 1 s, 2 s, 4 s … up to 15 minutes), and a
  name that 20 logins fail on within an hour is locked for addresses that have never signed in to it. Each kind of
  route has its own per-address rate limit.
- A loud warning, and a `warnings` entry in `/ready`, when requests arrive through a proxy while
  `RELAY_TRUST_PROXY` is off, which would turn every per-address limit into one shared limit. In that state a
  login lock lasts at most a minute.
- `GET /metrics` (Prometheus text format) behind `METRICS_TOKEN`, including billing counters, and `LOG_FORMAT=json`.
- A Gemini API key can no longer reach a log line or a client in an error message.
- The relay and its clients exchange a protocol version (`protocol` in `session.start` and `session.started`). A
  mismatch is reported, never refused.
- `location.update` accepts the phone's GPS speed (`speedKmh`), which the relay passes to the assistant and echoes
  in `ride.context`.
- Assistants for glasses and headsets no longer receive the helmet's riding rules, and an assistant with its own
  persona, on any device, no longer receives Max's own Chinese-and-English rule. The stock helmet assistant's
  instructions are unchanged.

### Web SDK 0.2.0

- New error codes: `usage_limit` (voice minutes used up, close code 4003) and `unauthorized` (credentials refused,
  1008), on first connect and on reconnect. Both used to surface as `connection`; `error.closeCode` is set on every
  close-driven failure. A refused microphone now reports `microphone`.
- A refused session retries once with a fresh token instead of six times with the same one.
- The widget speaks English and Simplified Chinese (from `language` or the page's `lang`), accepts a `strings`
  override, has a Close button, moves focus sensibly, and its error text meets contrast requirements in dark mode.
- Importing `max-voice-agent/widget` no longer throws during server rendering.
- `useVoiceAgent` follows changes to `url`, `token`, `language`, `voice` and `backend`.
- A `warning` event reports audio blocked by the browser (`resumeAudio()` fixes it from a click) and a relay on a
  newer protocol. `SDK_VERSION` and `PROTOCOL_VERSION` are exported.
- New [troubleshooting guide](docs/troubleshooting.md), a Vue/Svelte/Angular section, and a Next.js recipe.

### Max Speech

- A failed model load retries, then exits so a supervisor restarts it; `/healthz` answers 503 with the reason.
- Live sessions are capped (`SPEECH_MAX_SESSIONS`; 2 on `cpu`, 4 on `mlx`, 8 on `cuda`) with a handshake timeout.
  A full server refuses with close code 1013 and reason `busy`. A dead client's place is freed by the WebSocket
  ping within about 40 seconds; the idle timeout is off by default, so a muted rider is not disconnected.
- `ready` and `/.well-known/max-speech` state which languages live transcription supports, and a session that asks
  for another gets a `warning` message. Keyword biasing is reported as unsupported instead of silently ignored.
- Reply errors carry the reply `id`, so the relay reports a failing reply once.
- JSON bodies are capped at 256 KB (the lexicon at its own larger limit), at most 4 transcriptions run at once (a
  fifth gets 429 before its upload is read), and a partly downloaded model is detected instead of loaded.
- On Apple silicon, transcription and custom-voice synthesis no longer run on the GPU at the same time, and live
  speech goes first: a long transcription upload or a voice design gives way between its steps, and preset voices
  never wait for the GPU at all. Measured on an M5 Max during a 15-minute upload, a live sentence's first audio
  arrives in under half a second.
- A reply in a cloned voice no longer fails when two sessions speak at once.
- An upload must arrive within `SPEECH_UPLOAD_TIMEOUT_S` (300 seconds by default) or gets 408, a third
  simultaneous voice-design request gets 429, and a transcription or design whose client has left is stopped.
- Cloned voices record a hash of the audio, the caller's address and key fingerprint, and creations and deletions
  are appended to `voice-audit.log`.
- The local-voice compose file pins Ollama and waits for it to be healthy.

### Helmet board (RDK)

- The relay token is sent in the `Authorization` header, never in the URL. A plain `ws://` relay address on another
  host logs a warning, and `MAX_REQUIRE_TLS=on` refuses it.
- `rdk/deploy.sh` and `rdk/provision.sh` replace the hand-pasted rollout: staged, verified, with automatic rollback
  and a `--dry-run`. Activation logs to the board and records its outcome there, so a dropped ssh connection
  or a full disk cannot cancel a rollback, and a good release is kept (exit 3) when only the relay is unreachable.
  Only one activation runs at a time, and a deploy refuses to start while one is still running.
- `MAX_REQUIRE_TLS=on` refuses `MAX_RELAY_INSECURE_TLS=1`. The camera smoke tests are opt-in and never stop a
  running `max-vision`.
- Both services get systemd hardening drop-ins. The bench server (port 8081) listens on the board only unless
  `MAX_VISION_LISTEN=all`.
- An on-board smoke test (`pytest -m hardware`).

### iOS and Android apps

None of this has run on a physical phone yet; [docs/mobile-parity.md](docs/mobile-parity.md) lists the checks.

- Crash detection, the SMS speed guard and the typing lock now use the phone's own GPS speed. Until now the only
  speed came from the relay, and no real voice backend supplied one, so the speed gate never opened on a real ride
  and texting was allowed while moving. A reading older than 5 seconds (2 for crash detection) or without a usable
  speed counts as unknown, never as stopped. Crash detection never uses a relay speed, and remembers the last GPS
  speed for 15 seconds so a tunnel does not close its speed gate. The apps also send their speed with
  `location.update`, so the assistant's "moving fast" rule works.
- A phone call or Siri pauses the microphone and Max's voice and both come back afterwards without a tap, also
  when the system never reports that the interruption ended. On Android, Max holds audio focus for the session:
  other apps' music plays ducked, a session started during a call waits for it to end, and an app that keeps
  taking the audio never ends hands-free.
- Connecting or switching off a headset moves the audio without reconnecting to the relay. On iOS, replies no
  longer go silent after the audio engine stops for a route change.
- Losing the network no longer uses up the reconnect attempts. The apps reconnect as soon as it returns, and keep a
  connection that survives a change between Wi-Fi and mobile data.
- A text field in the captions panel sends typed turns to backends that accept them, and a status line shows when
  the assistant is looking something up.
- When the phone overheats or enters a power-saving mode, video recording stops (the clip is kept), then photos
  and other heavy work pause. The voice session and crash detection keep running, and Max says why once.
- Android: a microphone that fails mid-ride (a helmet headset that dies) stops voice only. Hands-free and crash
  detection stay on, Max says so once and keeps retrying the microphone. A phone call pauses Max even while
  another app holds the audio.
- iOS: an English and a Chinese app name and permission prompts; a "Relay not configured" card instead of a
  connection that can never succeed; clearer VoiceOver labels on the crash alarm, mute and hazard banner.
- Android: English is the default language with Chinese alongside; only the language and display choices are
  included in system backups, never transcripts, tokens, emergency contacts or captures.
- Both apps send the protocol version in `session.start`.
- Both apps are version 1.0.0 with a build number set at build time (`MAX_BUILD_NUMBER`, `-PversionCode=`). iOS
  contributors set `MAX_DEVELOPMENT_TEAM` in `ios/Config/Secrets.xcconfig`; Android release signing is configured
  through `MAX_RELEASE_*` variables. A Release build for an iPhone fails without `MAX_RELAY_HOST`.
- Synthetic crash scenarios are now tests on both platforms. They pin three known weaknesses without retuning:
  two potholes in quick succession and a spinning phone dropped while parked each raise a check-in, and a
  low-speed tip-over is not detected.

### Project

- `README.zh-CN.md` is now a Chinese version of the current README.
- `deploy-lightsail.command` deploys from `origin` and reads the host and key from an untracked `deploy.local.env`.
- CI runs once per pull request, tests the Python device client, and Dependabot proposes weekly updates. Pushing a
  `v*` or `sdk-v*` tag prepares a draft release.

## 2026-11-20 — Max Speech, a local speech server

- Max Speech (`speech-server/`, port 8790) serves OpenAI-compatible
  transcription (Whisper) and speech (Kokoro, with Chinese on Kokoro v1.1-zh)
  from models on a license allowlist, each pinned to a fixed revision. Profiles:
  `mlx` on Apple silicon, `cpu`, and `cuda` for transcription.
- A live session WebSocket (`/v1/speech/session`) with voice detection, smart
  turn-taking, streaming transcripts and spoken replies, and a new `max-speech`
  voice backend in the relay that uses it while the relay keeps the chat model,
  tools and persona.
- Voice cloning with consent from 5 to 30 seconds of speech (Apple silicon by
  default; on a CPU with `SPEECH_CLONING_MODEL=moss-tts-nano-onnx`; none on
  NVIDIA yet), and voice design from a description on Apple silicon with 24 GB
  of memory or more.
- A Voices section in the admin Studio to hear, clone, design and choose voices
  and edit pronunciations, proxied by the relay (`MAX_SPEECH=on` or
  `MAX_SPEECH_URL`). The assistant's voice is `voice.id` in its config.
- Docker images (targets `cpu` and `cuda`, API key required), a compose file
  that runs Max Speech with Ollama in place of Speaches and Kokoro-FastAPI,
  `start-speech.command` for Macs, and a deployment guide. CI builds the CPU
  image and checks its entrypoint.

## 2026-11-18 — Max Cloud Studio

- Every project opens in a Studio built for people new to voice agents:
  templates (website guide, support, booking, restaurant orders, sales,
  language practice), a voice picker, a language, instructions with a "help me
  write it" form, and up to 20,000 characters of knowledge the agent answers
  from.
- Talk to the agent in the console (voice or typed) before publishing it.
- No-code webhook tools with a test button and a per-project signing secret.
  Customer addresses are called only over https to public addresses, checked at
  connect time, with no redirects.
- One-line embed with no backend: list your websites, paste a script tag with
  the project's public id. Tokens are given only to listed websites and work
  only from them. The SDK gains a `project` option and the widget can dock
  bottom-left.
- Conversation history per project, kept 30 days.

## 2026-11-18 — Max Cloud: accounts, projects and prepaid balance

- A developer console at `/console`: sign up, create projects, paste a model
  key (OpenAI Realtime, Gemini Live or Grok Voice), set the assistant's name,
  instructions and greeting, and see balance, usage and activity. Project keys
  (`mpk_…`) mint session tokens, and a project's sessions run on its own key and
  persona, with none of the relay's tools and no QA recording.
- Prepaid balance at ¥0.15 a minute after 1,000 free minutes a month. Top-ups by
  WeChat Pay (Native) or Alipay (订单码支付) QR code once merchant credentials
  are set; until then the console asks customers to get in touch and
  `npm run cloud:credit` adds balance by hand. Every payment is verified and
  credited once.
- Model keys are encrypted at rest (AES-256-GCM bound to the project);
  passwords use scrypt; logins and project keys are stored as hashes.
- The stock Max names Henry (cooph2o) as its developer. Every mention of the
  previous company is gone. The apps are now `io.github.henrycooper86.max`,
  the data folder is `~/.max-relay`, and the server process is `max`.

## 2026-11-18 — Pricing, usage metering and monthly allowances

- A pricing page at `/pricing`: Open source (free, MIT), Max Cloud ($0.02 a
  minute with your own model key, first 1,000 minutes a month free, early
  access) and Enterprise (custom). Waitlist and sales conversations go to
  GitHub Discussions. The landing page now pitches voice agents for any
  product, and links the public repository.
- The relay counts voice minutes and tool calls per user and month
  (`usage.json`), reports them at `GET /v1/usage`, and can give each user a
  monthly allowance (`USAGE_MONTHLY_MINUTES`): a user who runs out gets an
  error and close code 4003, which the web SDK does not retry.
- `USAGE_WEBHOOK_URL` POSTs each finished session's usage, signed like tool
  webhooks, so the owner can bill their own customers (Stripe example in
  docs/usage-and-billing.md).

## 2026-11-18 — Voice agents for any product: tools, session tokens, web SDK

- Tools. The assistant can call functions mid-conversation on OpenAI
  Realtime, Gemini Live, Grok Voice and both pipeline backends. Code tools
  run in the relay (`toolsModule`), webhook tools POST to any backend with an
  optional HMAC signature (`tools[].webhook`), and client tools run in the
  page or app (`session.start.tools`, `tool.call`, `tool.result`). Every call
  reports `tool.activity`. Every call ends in exactly one result for the
  model, whether the tool succeeds, fails, times out or the session closes.
- Typed turns: `text.input` is answered aloud like a spoken turn.
- Session tokens. `POST /v1/session-tokens` (with the relay token) mints a
  short-lived `vst_` token. It opens voice sessions only, and can carry a
  `userId` and `context` the client cannot change.
- Web SDK (`sdk/`, built to `dist/sdk/` and served at `/sdk/`): `VoiceAgent`,
  a React hook, and a `<voice-agent>` widget that works from one script tag.
  It is also a typed npm package, `max-voice-agent`, with `/react` and
  `/widget` entry points. `npm run pack:sdk` builds it, ready to publish.
- A software assistant: `"device": "app"`. No wake word, riding context,
  built-in device actions or weather. It has a persona written for products,
  and English by default. `instructions`, `greeting` and `wakeWord` are new
  config keys. The client may pass untrusted `context`.
- With `VOICE_PROVIDER=mock`, an app assistant gets a keyless demo that
  detects speech, answers typed messages and runs tools for real.
- Status lines follow the session's language.
- Added `examples/web-embed`: a shop page with a token endpoint, a signed
  webhook tool, a code tool and a client tool.
- New README and guides: getting started, tools, configuration, voice
  backends, protocol, security and deployment. The helmet guide moved to
  `docs/max-helmet.md`.

## 2026-11-16 — Audio integration: contract, reference device client, test bench, hardware guide

- A device can declare what its own hardware does to the microphone
  (`session.start.audio`: echo cancellation, noise suppression, gain control,
  voice gating, wake word, microphones, speaker type). The relay answers with
  its plan in `session.started.audio`. A device that declares nothing is
  treated as before.
- With `wakeWord` the relay skips its own name check. With `voiceGate` it
  supplies the silence the device leaves out. With no echo cancellation and a
  speaker the microphone can hear, it asks the device to confirm
  interruptions.
- The web client declares what the browser reports about its microphone.
- Added `examples/device-client`: a single-file Python client for a Linux
  board, covering capture, playback, interruption and reconnect, with tests
  that run it against a scripted relay.
- Added `npm run bench:audio`: generates speech in wind, engine and street
  noise, and scores recordings for speech detection, recognition and echo.
- Added `docs/audio`: the audio contract, the test bench guide and a hardware
  guide.
- The relay's speech detector (Whisper pipeline and local model backends) no
  longer takes steady noise for speech. It filters out low rumble, lets its
  background estimate rise to a noise that starts and stays, and listens for
  300 ms before opening a turn. On the bench it went from firing on every
  recording at 10 dB or worse to none, and now finds speech in wind down to
  0 dB and in engine and street noise down to 10 dB.

## 2026-11-16 — Landing page, public configurator, onboarding and admin Studio

- Added the Studio API (`/auth/admin/studio`, admins only): read and save the
  running relay's assistant config with live reload, and upload or remove a
  logo (SVG or PNG; SVGs with scripts or external links are refused). Saved
  under `STUDIO_DIR`, outside the app directory. API keys are not exposed.
- An assistant whose config changes only look, logo or sound keeps the
  original Max prompts word for word.
- Added voice backend setup to the Studio API (`/auth/admin/studio/backends`):
  API keys (write-only), models, voices, the default backend and whether
  wearers may switch, laid over the environment and stored 0600 under
  `STUDIO_DIR`.
- A session now carries the app's language (`session.start.language`). When
  the assistant speaks it, every backend answers in it and the relay's own
  spoken lines are translated to English.
- The setup wizard configures the local model stack: servers, models and
  voices per stage, with a reachability check. It also works with piped input.

## 2026-11-16 — Ten-band equaliser, more presets, voice display styles

- Rebuilt the voice equaliser as a ten-band graphic equaliser with a preamp
  (60 Hz – 9 kHz, inside the bandwidth 24 kHz speech carries) and fifteen
  presets, including bass boost, treble boost, vocal, radio, telephone, loud,
  night and outdoor. Settings written for the earlier five bands still load.
- Added voice display styles (`wave`, `bars`, `mirror`, `dots`, `ring`) to the
  assistant profile and `/health`, with a default per device.

## 2026-11-16 — Framework for embodied devices: device presets, design templates, voice equaliser, local models

- Added device presets (`server/device-presets.ts`): motorcycle and bicycle
  helmets, sunglasses, smart glasses, assistive glasses for blind and
  low-vision wearers, AR and VR headsets. Each sets the wearer wording, the
  device-specific conduct in the persona, and a default template and equaliser.
- Added a relay-side voice equaliser (`server/audio-eq.ts`): bass, mid,
  presence, treble and gain with presets (flat, clarity, wind, open-ear, warm,
  quiet) and a soft limiter. Applied to reply audio on every backend; settable
  in `assistant.config.json` and per session (`session.start.equalizer`).
- Added `template`, `theme` and `templateSwitching` to the assistant profile
  and `/health`, with validated token overrides.
- Added local, open-weight backends: `local` (speech-to-text → chat model →
  text-to-speech on OpenAI-compatible local servers, with WAV speech support)
  and `local-realtime` (a self-hosted OpenAI-Realtime-compatible server), plus
  `docker-compose.local-voice.yml` and `docs/local-models.md`.
- Added a logo per device (`brand/devices/`): a helmet for helmets, glasses
  for glasses, a headset for headsets. The relay serves the configured device's
  mark, or the owner's own `logo`, at `/brand/logo`; `npm run brand` writes the
  web favicon, iOS app icon and Android launcher icon from the same file.
- The web HUD shows an ended session as ended while the relay socket stays warm.
- Not covered: the local backends are tested against scripted servers only;
  iOS and Android do not yet apply design templates.

## 2026-11-16 — Assistant kit: your own name, device and voice backend; Visor redesign

- Added `assistant.config.json` (`server/assistant.ts`): name, device (helmet,
  glasses, other), wake names, languages, maker, accent colour and an optional
  persona override. With no file the relay is the original Max assistant,
  prompt for prompt. `/health` now reports `assistant` and `voice`.
- Added four voice backends beside Doubao and the demo: OpenAI Realtime, xAI
  Grok Voice, Gemini Live, and a Whisper pipeline (speech-to-text → chat model
  → text-to-speech over OpenAI-compatible endpoints, local servers included).
  They share one session core (`server/providers/live/session.ts`) for the wake
  word, device actions, navigation speech, vision, weather and memory.
- Clients may pick a configured backend per session
  (`session.start.voiceProvider`); `VOICE_PROVIDER_SWITCHING=off` disables it.
- Added `npm run setup`, `assistant.config.example.json` and the new keys in
  `.env.example`.
- The wake-word matcher is configurable (`createWakeMatcher`,
  `configureWakePhrase`); the Doubao backend takes its persona, bot name and
  hotwords from the assistant profile.
- Redesigned the web HUD, Admin/Testing workspaces, iOS and Android apps on the
  shared "Visor" design system, with the assistant name, accent colour and a
  voice backend picker driven by the relay.
- Not covered: the nav fabrication guard and the board's Doubao-TTS
  confirmation path remain Doubao-only; the new backends rely on the grounding
  prompt and on the engine voicing relay lines on the embedded board. The new
  backends are verified against scripted upstreams, not live vendor accounts.

## 2026-10-21 — QA tools join Testing; Administration becomes account-only

- Moved quality overview, release validation, diagnostics, and versioned testing
  policy into the role-gated Testing workspace (`/#/testing/{quality,releases,
diagnostics,policies}`); reviewers and admins see them, testers stay on
  overview/plans/evidence. Raw technical details remain behind explicitly
  labelled, initially closed disclosures for reviewers/admins only.
- Restricted Administration (`/#/admin/{overview,accounts,audit}`) to admins,
  with an account administration overview replacing the QA overview and a
  read-only audit history separated from testing policies. Reviewers no longer
  get an Administration entry.
- Paused QA background refresh while in Administration and resumed it on return;
  drafts and cached evidence are preserved across the workspace switch.

### Added

- **iPhone companion navigation for the RDK helmet** — an authenticated iOS account can pair to a
  durable RDK device with a six-digit single-use code and explicitly start/stop Helmet Ride. The
  phone forwards precise current fixes over the independent `/companion` socket while locked; the
  RDK owns Amap route requests, far/near/now prompts, rerouting, stale-location pause/resume,
  arrival, HUD state, and ranked playback so armed ADAS alerts retain priority. Pairing and ride
  state do not auto-start on login or relaunch; unpair/logout/force-quit stop forwarding. Binding
  persistence contains only account/device metadata at owner-only permissions, companion metrics
  are aggregate-only, and neither relay nor iOS persists fixes. Added deterministic real-component
  end-to-end/privacy coverage plus a PENDING-until-observed physical/deployment evidence template.

- **Companion discovery pairing (iOS, Phase 1)** — unpaired boards broadcast a
  rotating, secret-free discovery token via mDNS under `_maxhelmet._tcp`
  (TXT record `dt=<token>`). The iOS app scans Bonjour on the pairing screen,
  lists nearby helmets by discovery beacon, and pairing completes with a spoken
  prompt ("检测到配对请求，请说"确认"。" — rider confirms by saying 确认). The HUD's
  配对广播 status line shows discovery transport liveness; `discovery: off` while
  unpaired means both transports failed — check journal for `[discovery]` lines.
  The six-digit code path (HDMI HUD / SSH forward) remains unchanged as fallback,
  useful when Bonjour is blocked or after network loss. Phase 2 (BLE) and Phase 3
  (Android) are separate.

- **Crash detection & emergency escalation (iOS)** — during a hands-free session
  the phone's IMU watches for a crash signature (≥4.5 g sustained pulse or ≥6 rad/s
  tumble, then stillness; speed-gated below 10 km/h). A pure, trace-tested
  `CrashEngine` (`ios/MaxHelmet/Crash/`) drives the flow: 15 s spoken check-in
  ("你还好吗？", cancel by tap or "我没事") → 30 s full-screen alarm with siren and
  GPS coordinates → one `crash.alert` to the relay. New protocol events
  `crash.alert` / `crash.cancel` / `crash.ack` / `crash.simulate`
  (`protocol/agent-events.schema.json`); relay module `server/crash-escalation.ts`
  with a pluggable notifier — log-only by default (`CRASH_NOTIFIER=log`), so the
  ack honestly reports `unconfigured` and Max tells the rider to dial by hand.
  Post-escalation cancel sends a 误报 follow-up. Alarm survives session death;
  un-acked alerts resend on reconnect; 10 s without an ack shows
  "服务器未确认 — 请手动拨打". Settings add an emergency contact (Keychain,
  name-or-number via the contacts resolver), a relay opt-in (default **off** — the
  one carve-out to "contact numbers never leave the device"), the alarm call
  target (120 / contact), and a 仅记录 mode to harvest real-ride traces before
  arming. New 事故 mock scenario rehearses the whole flow without hardware; web
  and Android ignore the new events. Honest limits: voice cancel needs the
  network (ASR is server-side), and iOS cannot place calls itself — the call
  button needs a human tap.

## 2026-10-20 — Separate Testing and Administration

- Split the web workspace into dedicated Testing and Administration entries,
  routes and navigation. Testers stay in Testing; reviewer/admin permissions
  remain enforced independently by the server.
- Added a concise testing overview and read-only assigned test plans with
  readable names, instructions, device guidance and scoped progress. Browser
  task setup respects draft departure guards and supports blocked-run recovery.
- Removed raw IDs, build hashes, diagnostic tables and raw check details from
  Testing. Conversations provide plain-language results and feedback; mobile
  detail hides list filters. Technical diagnostics and management stay in Admin.
- Separated incomplete recordings from passing results and added current-catalog
  validity filtering before result totals/pagination. Missing response timing is
  explained without falsely reporting slow responses; hidden build filters do
  not carry into Testing.
- Preserved account/role-scoped drafts across panel switches and reload, and
  kept browser Back/Forward navigation between the voice app and workspaces.

## 2026-10-20 — Web admin operations workspace

- Replaced the dark-green, densely stacked admin layout with neutral charcoal
  surfaces, consistent controls, action-first overview, compact mobile navigation
  and a profile menu for account utilities and language.
- Added shareable admin section, release, session and filter URLs with refresh
  and browser-history support. Missing run/session links no longer select
  unrelated actionable records.
- Reorganized evidence into a session list and Conversation/Diagnostics/Review
  detail views; moved test setup and aggregate diagnostics into disclosures.
  Added server-side transcript search across unloaded pages and composable
  tester, build, platform, quality and independent-review-status filters.
- Preserved account/role-scoped evidence drafts across triage and reload, with
  explicit discard cleanup and protections against stale search/save responses.
  Empty, collecting, invalid and missing-measurement states no longer imply PASS.
- Grouped release coverage by case/platform, capped progress per requirement,
  added actionable blockers and a separate confirmed administrator approval.
  Late creation requests cannot replace a newer release selection.
- Added complete policy threshold comparisons, inline validation and reviewed
  publication; external policy changes preserve dirty drafts and block stale
  publication. Audit entries use readable labels, linked records, filters and
  expandable technical details. Account/invite groups retain destructive
  safeguards and clipboard fallback; admin copy is localized in English/Chinese.

## 2026-10-15 — Browser navigation session isolation

- Reset browser navigation when a settings change replaces the relay session.
  Pending location/route work and active guidance are retired before reconnecting,
  so old command results and route prompts cannot leak onto the replacement socket.
  Regression coverage exercises pending location, route lookup, active guidance,
  stale route responses, and successful navigation in the new session.

## 2026-08-11 — Helmet board: a review pass over `rdk/`

A read of the whole embedded client, agent and sidecar, and the eleven things
it turned up. Everything here is bench-verified by test only; none of it has
been on the board yet, and the standing live checks in rdk/README.md still
apply — in particular a conversation with barge-in, because the alert audio
path changed.

**Security — the bench surface now authenticates.** Ports 8080 (HUD) and 8081
(sidecar) both bind `0.0.0.0`, the sidecar runs as root, and neither was
authenticated: any peer on the network could stream the helmet cameras, list
and download every recorded clip, read the rider's live transcript and
destination, and destroy a capture with a plain cross-origin `POST` that needed
no token, no header, and no readable reply. Both ports now require
`MAX_VISION_TOKEN` from any peer that is not the board itself, fail closed when
it is unset, and say so on start. The HUD is gated alongside the sidecar
deliberately — it carries the token so the browser's own fetches work, so
serving that page to a stranger would have handed them the key. Holding the
token is admission, not locality: pairing-code redaction still keys off the
peer address, so a token-bearing LAN browser still never sees the code.
`/preview/*` also obeys the `MAX_VISION_SHARE` consent gate now, which it had
always been exempt from — the larger of the two frame leaks, not the smaller.
**The HUD's camera panels therefore need `MAX_VISION_SHARE=1`.**

**A slow control client could stall hazard detection.** Broadcasts wrote
straight to the connection's socket under a lock, with no timeout, from the
ADAS threads. A client that stopped reading blocked detection itself — an alert
could not be reported because a watch frame queued seconds earlier was still
being written. Each connection now has a bounded outbox and one writer thread:
a reading client still loses nothing, and a wedged one costs one bounded wait
before it is dropped from the event registry.

**Two captures could become one file.** Gallery ids carried a per-process
counter, not the per-second one the docstring claimed, so the first capture
after a restart took the bare timestamp back. Reusing that directory overwrote
a photo — or, since segments open with `"ab"`, appended a new clip onto the old
one under a manifest describing only the new. The board has no RTC, so every
pre-NTP boot stamps from the same fake epoch, which is exactly when two runs
report the same second. Ids are now checked against the disk as well as the
current second.

**Rerouting could wedge for the rest of a session.** A reroute request had no
timeout, unlike the start path, so a reply that never arrived left the record
set forever: no further attempt, and the HUD stuck on `rerouting`. It now
expires and returns to `guiding` on the route the rider is already following —
a missing reply is not evidence that no route exists.

Also: the HUD transcript is capped (it grew for the life of the process and was
recopied on every streaming caption); the alert WAV parser walks the chunk list
instead of trusting fixed offsets, where a metadata chunk turned 480 samples of
speech into 516 samples of chunk header played as a collision warning; a
`shutdown` that cannot start is logged instead of taking the agent down as an
unhandled `error` event; a recording start/stop race could leak a writer thread
spinning for the life of the process; `start_adas` moved out of `service.py`,
which is run as `__main__` and so was being loaded a second time as a duplicate
module; and the relay's socket factory is handed the same options the real
constructor gets.

Repo hygiene, both found while checking the above: the RDK agent's TypeScript
was type-checked by nothing (`rdk/agent/tsconfig.json` was referenced by no
script or CI job) and is now part of `npm run check`; and a stale git worktree
under `.claude/` was supplying 923 of the 2231 test cases a local `npm test`
collected, so 41% of every run re-tested an abandoned branch.

## 2026-08-01 — Helmet board: dual cameras that tell the truth

RDK X5 embedded client (`rdk/` — the day-by-day record lives in
rdk/README.md's bench findings):

- Gave each camera its own ROS topic and node name. The vendor `mipi_cam`
  hardcodes `/image_raw`, so two cameras interleaved both sensors into every
  subscriber — visible as preview/recording flicker, and it blinded the
  frame-staleness watchdog. Verified live: one publisher per topic, ~30 fps
  each, and killing a camera node now self-heals in ~20 s.
- The vision sidecar exits for systemd retry when a camera that i2c detected
  fails to open (the OV5647's documented boot-time ISP stall) — a half-blind
  boot no longer needs a human restart.
- Recordings are honest about time: the manifest stamps the achieved write
  rate alongside the wall-clock duration, playback paces from it (1× is real
  time; ½×/2× multiply the clip's own rate), and the parallel per-side encode
  lifts dual-camera recording from 4–7 fps to a measured 9.8.
- Hazard alerts preempt by severity: a critical clip cuts a caution clip's
  tail instead of queueing behind it; equal severity still queues and rider
  speech still never cancels an alert. Inert until alert audio is armed.
- Fixed the relay client's intentional-disconnect path (the close event was
  swallowed by its own stale-socket guard) and made ride scoring name records
  a corrupted shadow log leaves unscored instead of dropping them silently.
- The gallery no longer trusts the boot clock: the board has no RTC, so a
  capture started seconds after power-on carries a pre-NTP `pair-20000101-…`
  id and used to file itself at the bottom of the grid dated 01-01. Listing
  order and the capture-time label now follow the manifest's mtime whenever
  the id's stamp predates the project.
- Closed the review-parked ADAS micro-issues: `clip.py` refuses an alert's
  empty-segment sentinel with its meaning instead of handing ffmpeg a
  directory, and two previously untested claims — legacy no-fingerprint
  records scoring under the ride's first header, and replay driving the ego
  estimator with the same verdicts as a forced gate — are pinned by tests.

## 2026-07-19 — Reliable per-user recall

- Expanded authenticated recall from the last 8 turns to the full bounded
  24-turn window and added direct, injection-resistant instructions for
  answering follow-up questions from earlier conversations without invention.
- Added up to 12 account-scoped facts that riders explicitly ask Max to
  remember in Chinese or English; pinned facts persist beyond the rolling
  dialogue window and are removed by the existing forget action.
- Refreshed the account memory badge during active use so newly saved turns and
  pinned facts no longer appear stuck at the login-time count.

## 2026-07-19 — Cross-account privacy and production delivery guardrails

- Migrated username-keyed legacy memory by discarding only the ambiguous
  records instead of treating an otherwise healthy memory store as corrupt.
- Scoped web, Android, and iOS transcript caches by immutable account UUID and
  discarded ambiguous device-global legacy caches, preventing a second login
  on a shared device from seeing the previous rider's local conversation.
- Bounded reassembled WebSocket messages to 64 KiB, disabled per-message
  compression, added slow-client HTTP timeouts, and gave hashed client assets
  immutable caching while keeping the HTML shell revalidated.
- Extended readiness to fail when account or durable user-memory storage is
  corrupt/unwritable, and made build identity read the package version plus
  deploy timestamp instead of relying on npm lifecycle environment variables.
- Hardened deployment provenance: production deploys require a clean `main`
  checkout matching `origin/main`, stage dependencies before an atomic directory
  activation, automatically roll back failures, then poll health and readiness
  for the exact build SHA. The default MR template captures risk, local
  verification, review, and delivery checks.
- Removed the inactive GitLab CI configuration while the project has no runner;
  full local checks and dependency auditing remain mandatory in every MR.
- Required the manual live release gate to match an administrator-approved
  build; passing metrics alone can no longer authorize deployment.

## 2026-07-19 — Per-user memory and relay protocol hardening

- Added private, server-owned conversation memory for authenticated users:
  the latest validated session snapshot and a bounded 24-turn history survive
  reconnects, devices, and relay restarts. Only 8 recent turns enter the live
  prompt, explicitly marked as untrusted transcript context.
- Added authenticated memory metadata/forget endpoints and a two-step account
  bar control. Deleted accounts also lose their saved memory; anonymous and
  operator-token sessions never share a memory identity.
- Serialized client WebSocket messages in wire order and reject pre-start
  audio/control traffic plus duplicate `session.start` events, closing races
  that could initialize providers and QA evidence out of order.
- Made mocked Doubao tests credential-independent through Vitest-only setup,
  added memory/persistence/isolation/prompt and protocol-order regressions,
  and added `npm run check` as the single local/GitLab verification command.

## 2026-07-15 — Live-agent QA control plane and release governance

- Moved private tester evidence out of the public `/health` poll into
  authenticated summary, cursor-paginated session, replay, run, review,
  policy, and audit APIs. Testers are self-scoped; the new reviewer role can
  operate QA without receiving account/policy/destructive admin privileges.
- Added a SQLite operations/evidence index alongside the append-oriented JSONL
  recovery archive: risk-weighted release runs, cross-platform assignments,
  durable issue triage, reviewer notes, immutable policy history, audit events,
  and an explicit approved regression baseline now survive deployments.
- Evidence startup now repairs older permissive filesystem modes: the default
  storage directory is `0700`, while SQLite, its journals, and JSONL archives
  are `0600` because they may contain tester identities and transcripts.
- Added SHA-256 integrity verification over captured evidence. Reviewer notes
  and current-policy replays remain mutable without changing the capture hash;
  mismatched evidence is excluded from release and regression decisions.
- Strengthened decisions with per-case sample minimums, required web/iOS/
  Android cohorts, matched case/platform/network/language regression, strict
  assignment credit, and admin-only approval blocked by incomplete coverage,
  open reviews, gate failure, or baseline regression.
- Expanded the admin UI with release-run planning, coverage assignments,
  durable issue ownership/disposition, policy versions, audit history,
  paginated evidence, captured-vs-current evaluation drift, audio quality, and
  role management. The old browser-local failure watermark is replaced by the
  shared review queue.
- Web sessions now report aggregate frame rate, drops, jitter, clipping, and
  silence. Native clients accept run/assignment/test-case attribution and no
  longer send fake `ios-local`/`android-local` commits; Android resolves git at
  build time and iOS accepts `MAX_GIT_COMMIT` as a build setting.
- Added a 24-case deterministic fault matrix, a live release-gate report CLI,
  and GitLab jobs that retain build and release-decision artifacts.

## 2026-07-15 — Security, QA evidence, and session-lifecycle hardening

- Closed a remaining registration bypass on token-protected relays: an
  arbitrary string in `inviteCode` no longer satisfies the HTTP guard when no
  relay token was presented. The account layer now independently requires and
  revalidates a real single-use invite before and after password hashing.
- Retained JSONL sessions are re-evaluated with the current deterministic
  policy on load. Persisted `quality`, `validity`, and check results are treated
  as derived snapshots, so an old false pass cannot keep feeding today's
  release gate after the evaluator changes.
- Regression comparison now skips previous builds that contain only invalid
  evidence and selects the latest previous build with at least one valid run.
- Wake-word evaluation now mirrors the live bounded follow-up window instead
  of leaving the gate open forever after the first "Max". Emergency cases
  require actionable guidance, and ADAS cases require both a hazard cue and a
  direction or safe response rather than passing on a generic direction word.
- Temporary `/auth/me` network or 5xx failures no longer sign an active tester
  out; only an explicit 401 invalidates the stored session. Failed microphone
  or AudioWorklet setup now releases every media resource and closes the
  just-opened upstream voice session instead of holding a mic/provider slot.
- Relay event validation clamps negative counters/timers and out-of-range HUD
  values. Updated `tsx`/`esbuild` in the lockfile to remove the remaining
  low-severity development dependency advisory.

## 2026-07-05 — iOS & Android: tester turn feedback reaches parity with the web HUD

Both native apps can now flag a bad turn from the captions overlay (字幕):
tap "有问题?" on any final turn of the live session and pick a preset reason
(听错了 / 回答不对 / 太慢 / 不安全). The same `turn.feedback` event the web
client sends carries it to the relay, so flags land in the admin session
replay and downgrade the evaluation to watch identically across platforms.
Mirrors the web's safety rule: only current-session turns are flaggable
(feedback floor set at socket open, connection-gated), so a restored
transcript can't tag the wrong relay-side turn. Flags persist locally with
the conversation log on both platforms. Android compile green; Swift parse
clean (no Xcode on this machine — simulator walkthrough pending).

## 2026-07-05 — Testing platform: turn feedback, build tagging, fail alerting

Three additions aimed at the tester and admin experience. 187 tests green (6
new), tsc/eslint clean, verified end-to-end against a live relay (WS drive
script + real browser walkthrough of the admin panel).

### Release gate, regression comparison, and invalid evidence

- `/health.testing` now exposes a release gate for the currently deployed build:
  required test-case coverage, valid/invalid evidence counts, fail/watch
  blockers, p95 latency, and per-case status.
- The retained-session snapshot now compares the current build against the most
  recent previous build with valid evidence, reporting p95, score, fail-rate,
  and TTS fallback-rate drift.
- Completed sessions now carry a validity classification. Too-short runs,
  missing transcripts, missing required rider/agent turns, and missing required
  mic audio are marked invalid evidence and excluded from release/regression
  scoring instead of polluting pass/fail rates.
- The admin testing panel now surfaces release gate details, regression findings,
  and invalid evidence counts above the tester/session drilldowns.

### Stronger deterministic QA scoring

- Test cases can now declare expected rider/agent exchange shape, a transcript
  response-order budget, and case-specific agent evidence signals.
- The evaluator now fails rider-only sessions, fails non-ADAS sessions where
  Max speaks before the rider prompt, downgrades overly slow transcript
  responses to **watch**, and requires wind/noise plus degraded-network cases
  to contain relevant scenario evidence instead of passing on generic replies.
- Golden replay coverage now includes wind/noise safe-repeat and degraded
  network recovery fixtures.

### Tester turn feedback (web HUD → relay → admin replay)

- Testers can flag any turn of the live session in the HUD transcript
  ("有问题?" → one-tap preset reasons: 听错了 / 回答不对 / 太慢 / 不安全). A new
  `turn.feedback` client event carries it to the relay, which attaches the
  reason to the matching transcript turn (speaker + text match, latest-final
  fallback) and mirrors it into the tester's rolling conversation history.
- The evaluator gained a `tester-feedback` check: any flagged turn downgrades
  the session to **watch**; with no feedback the check is **skipped**, not
  passed — silence must not inflate the score.
- Flags survive history persistence and show as red ⚑ chips in both admin
  replay views. Only current-session turns are flaggable client-side (a
  restored turn could otherwise tag the wrong server-side turn).

### Build tagging for release comparison

- `deploy-lightsail.command` stamps `build-info.json` (short SHA + deploy
  time) before rsync; the vite build and the relay read it (env `GIT_COMMIT`
  → stamp file → local git → "local"), so web sessions and `/health` now
  carry the real deployed commit instead of hardcoded `"local"`/`"unknown"`.
- The admin panel shows the relay build in the 测试统计 header (构建 abc1234)
  and each session replay gets a Build cell (`appVersion · gitCommit`) — a
  latency regression can now be pinned to the deploy that introduced it.

### Fail alerting in the admin panel

- New failures are impossible to miss: a red "N 个新失败" pill in the stats
  header counts fail sessions this admin hasn't reviewed (watermark in
  localStorage), ignoring the current tester/quality filters. Clicking it
  jumps straight to the newest failing session with the Fail filter applied.

## 2026-07-05 — Final hardening sweep: 20+ fixes across relay, web, iOS, Android + password change

Three parallel deep reviews over the auth stack, the web auth UI, and both
native apps; every confirmed finding fixed in one pass. 181 tests green (7
new), tsc/eslint/prettier clean, Android compile + unit tests green, Swift
parse clean, key web flows re-verified in a real browser.

### Security (relay)

- **Registration on token-protected relays requires the relay token or an
  invite** — open self-registration let any stranger mint a session that
  bypassed `RELAY_AUTH_TOKEN` (and become admin on a fresh relay). The web
  client sends its stored relay token with auth POSTs; `validateConfig` now
  warns about the token+open-registration combination.
- **Invites are single-use under concurrency** — the code was validated before
  the scrypt hash and consumed after, so two concurrent registrations (or one
  racing an admin revocation) could both ride one invite. Re-validated and
  consumed post-hash; regression tests cover both races.
- **Corrupt accounts file now fails CLOSED** — a truncated `accounts.json` was
  indistinguishable from "no users yet" and silently reopened transcripts,
  clears, and the voice line. Non-ENOENT load errors now lock the gates, log
  loudly, and refuse registration (no stranger-becomes-admin over broken data).
- Login racing a user deletion no longer mints a dead token; sessions capped
  at 20 per user (oldest evicted); invite codes doubled to 128-bit and only
  logged truncated; failed logins and rate-limit hits are logged;
  `AUTH_ATTEMPTS_PER_MINUTE` is configurable and the proxy warning now covers
  the auth limiter.

### Added

- **修改密码** — `POST /auth/password` verifies the current password, swaps
  salt+hash, and revokes every OTHER session (a stolen token dies with the
  password) while keeping the caller's. Web UI on the account bar; verified
  end-to-end in the browser.

### Fixed (web)

- The login gate **booted into "register the first admin" mode for every
  anonymous visitor** on an established relay (health raced the render) and
  stuck there. The gate now waits for `/health` (4 s grace), then opens in
  login mode; the form re-derives when auth status changes.
- **Space could start a hidden mic session behind the login gate** — the
  hands-free hotkey now exists only inside the unlocked HUD.
- **Expired sessions re-lock the gate** — `/auth/me` is revalidated every
  minute; a dead session drops the identity, closes the socket, and returns to
  the login page (previously the HUD stayed unlocked with a stale identity
  forever).
- One credential precedence everywhere (`credentialToken()`): the WS used
  relay-token-first while HTTP used session-first, so a stale credential could
  shadow a valid one differently per channel; `canClear` now mirrors what is
  actually sent. Health responses are monotonic (no post-login flash of the
  locked-stats banner); the two-step clear confirms carry their target id (a
  poll reshuffle can no longer retarget an armed delete); the admin overview
  refreshes every 30 s and shows a real error instead of eternal "loading";
  restored sessions re-tie the tester id to the account; empty testing
  catalogs can't crash the panel.

### Fixed (iOS + Android)

- **A refused upgrade (401) left a zombie hands-free session** — mic
  capturing, audio route claimed, no reconnect — and the next helmet tap
  stopped the zombie instead of retrying, so login "didn't work" without a
  second tap. The rejection now ends hands-free like the idle-close path, and
  a successful login **auto-restarts the session**.
- **Stale-identity recovery**: a 401 while "logged in" (expired/revoked
  session) now drops the dead identity and opens the login form — previously
  the sheet never auto-opened and showed only the identity row.
- **The login session token is stored separately** from the manual 认证令牌
  field, so signing in/out no longer destroys a pasted operator relay token;
  the socket presents session-first with manual fallback.
- Android: the settings sheet no longer re-opens on rotation while a 401 is
  outstanding (the flag is consumed when handled); transcript ids are computed
  outside the retryable state update. iOS: URLSessions are invalidated when
  replaced (delegate retain leak). Both: `?token=` is replaced, not
  duplicated, when the relay URL already carries one; the password field is no
  longer cleared before a failed login's result.

## 2026-07-04 — Fix: cumulative ASR partials no longer concatenate into garbage transcripts

Doubao streams cumulative whole-utterance hypotheses within a rider turn
("我", "我也", "我也看到"…), but the relay APPENDED each one to the turn text.
Live captions looked fine (clients replace non-final items in place), but the
final rider transcript introduced in the review sweep flushed the whole
concatenated pile — the 上一指令 card and the tester chat drilldown showed
"我 我也 我也看到 我也看到你的 …" walls of text. The newest hypothesis now
REPLACES the turn text (`server/providers/doubao.ts`), matching the
replacement semantics clients and the stats merge already use; the wake
window latches once opened, so gating is unaffected. New end-to-end
regression test streams three cumulative hypotheses and asserts the final
turn is exactly the last one.

Note: previously recorded sessions keep their garbled rider text in the
testing history — clear the affected tester (or session) from the admin
panel to drop them.

## 2026-07-04 — Web visor: sound-wave visualizer replaces the LED segment strip

The nine chunky "LED teeth" on the helmet visor are now a 27-bar waveform
(`src/components/HelmetVisual.tsx`): thin bars whose amplitudes follow a bell
envelope with a deterministic ripple. While **Max replies**, a CSS travelling
wave rolls through the bars (one shared keyframe phase-shifted per bar with
negative delays, each bar peaking at its own `--amp`); while the **rider
talks**, the bars are driven live by the mic level as before; while Max
**thinks**, the same phase trick at low amplitude reads as a scanning shimmer;
at rest it settles into a faint flat line. `prefers-reduced-motion` holds a
steady mid-height instead of animating. All four states verified in a real
browser (screenshots of travelling crest at two phases, shimmer, and idle).

## 2026-07-04 — Native in-app login for iOS and Android

Riders sign in with the same username/password as the web platform, right in
the apps — no more copying session tokens between devices. Verified:
`swiftc -parse` clean on all four changed Swift files, Android
`compileDebugKotlin` + unit tests green.

### Added

- **AuthClient** (`ios/.../Agent/AuthClient.swift`,
  `android/.../agent/AuthClient.kt`) — POSTs `/auth/login` / `/auth/logout`
  against the relay, deriving the HTTP base from the relay WebSocket URL
  (ws→http, wss→https) and honoring the self-signed trust toggle exactly like
  the socket. Relay error messages (wrong password, rate limited) surface
  verbatim.
- **设置 → 账号 section** on both platforms — logged out: username/password
  inline form; logged in: identity row (显示名 · @username · 管理员/测试员)
  with 退出登录. On success the session token lands in the existing
  `authToken` setting, so the WebSocket connect, reconnects, and
  settings-change restarts all just work; the manual 认证令牌 field stays as
  the operator fallback. Logging out stops an active hands-free session (its
  authorization just ended) and invalidates the relay session best-effort.
- **401 auto-recovery** — the session state grew `authRequired`; when the
  relay refuses the upgrade with 401 and nobody is signed in, the settings
  sheet opens automatically on the 账号 section, and the status line now says
  "需要登录：在设置的「账号」里登录" instead of pointing at the token field.

## 2026-07-04 — Native apps: clear 401 guidance now that the relay requires login

The site-wide login gate broke anonymous native-app connections by design
(the relay refuses `/agent` without a token once accounts exist), but both
apps handled the rejection badly. iOS showed "中继拒绝连接（HTTP 401），请检查
中继地址" — pointing at the address when the fix is a token; Android ignored
the HTTP response entirely and burned six reconnect attempts against a hard
401 before a generic failure line.

- **iOS** (`AgentSession.swift`): a 401 upgrade rejection now shows
  step-by-step guidance — log in on the web HUD, tap 复制令牌（App 用）,
  long-press the Max logo, paste into 认证令牌 — and does not retry.
- **Android** (`AgentSession.kt`): `onFailure` now passes the HTTP response
  code through; any non-101 upgrade rejection stops the retry loop and shows
  the same 401 guidance / generic status message as iOS.
- Both settings sheets relabel 认证令牌 from "可选" to "网页「复制令牌」获取",
  and the README troubleshooting table gains the 401 row.

Verified: `swiftc -parse` clean, Android `compileDebugKotlin` green. (No
Xcode on this Mac — iOS build/UI verification happens on the dev machine.)

## 2026-07-04 — Invites, admin account management, App token copy, futuristic login

174 tests green (3 new), tsc/eslint/prettier clean, production build verified;
full invite round trip (create → link → invited registration → consumption →
tester deletion) verified live in a real browser.

### Added

- **Single-use invite links** — admins onboard testers while
  `AUTH_REGISTRATION=off` keeps strangers out. `POST /auth/admin/invites`
  mints a 7-day, single-use code; the tester opens `/?invite=inv_…`, the login
  gate switches to registration with an invited hint, and the code is consumed
  by the registration it admitted (expired/revoked codes are refused).
- **账号管理 admin block** on the testing panel — lists all accounts (role,
  last login), generates/copies/revokes invites, and deletes tester accounts
  with the two-step confirm (sessions die with the account; admins can never
  be deleted, so the relay can't end up administered by nobody).
- **复制令牌（App 用）** on the account bar — copies the login session token
  for pasting into the iOS/Android 认证令牌 field, so native apps connect with
  a personal session instead of a shared operator secret.
- **Futuristic login page** — drifting aurora orbs, panning perspective grid,
  pulsing horizon line, breathing helmet logo, glowing card border with a
  periodic scanline sweep, animated status dot, and glow focus states. All
  pure CSS, fully disabled under `prefers-reduced-motion`.

## 2026-07-04 — Site-wide login gate: the whole HUD (and the voice line) now requires an account

**Follow-up (same day):** the login page now ALWAYS comes first, like a normal
website — on a fresh relay (zero accounts) it shows first-run admin
registration ("首次使用：注册第一个账号，该账号将成为管理员") instead of booting
into the open HUD with the register form buried in the testing panel, which
proved unfindable in practice. The relay-side open mode (WS, stats) with zero
accounts is unchanged.

171 tests green (1 new), tsc/eslint/prettier clean, production build verified,
full register → logout → gate → login round trip verified in a real browser.

### Added

- **Full-screen login page** (`src/components/LoginGate.tsx`) — once any
  account exists on the relay, unauthenticated visitors see a branded login
  card instead of the HUD, like a normal authenticated website. Registration
  is offered on the same card while `AUTH_REGISTRATION=on`. Auth state now
  lives in `App` (shared by the gate and the testing panel); the login/register
  form is one component (`AccountForm`) reused by both the gate and the
  panel's bootstrap register bar.
- **The gate is enforcement, not decoration** (`server/auth.ts`) — the
  `/agent` WebSocket now refuses anonymous connections as soon as the first
  account exists (previously it only required a token when `RELAY_AUTH_TOKEN`
  was set), so hiding the UI can't be bypassed by talking to the relay
  directly. Session tokens and the relay token both satisfy the gate; with
  zero accounts and no relay token the relay stays plug-and-play open.

### Changed

- Logging out stops the mic and closes the relay socket (the session that
  authorized it just ended) before dropping back to the gate; `disconnect` is
  now part of the agent hook's public surface.

## 2026-07-04 — User accounts: registration, login, roles, and gated admin actions

170 tests green (9 new), tsc/eslint/prettier clean, production build verified.

### Added

- **User accounts, dependency-free** (`server/accounts.ts`) — register/login
  with scrypt password hashing (node:crypto, per-user salt, timing-safe
  compares), opaque `sess_…` tokens with a configurable lifetime
  (`AUTH_SESSION_DAYS`, default 30), persisted to
  `~/.max-relay/accounts.json` with atomic write-then-rename on a
  serialized queue (mode 0600). The **first** registered account becomes the
  admin; later accounts are testers. Login failures return one uniform message
  so responses don't reveal which usernames exist, and unknown-user logins
  still run a dummy scrypt so timing doesn't either.
- **Endpoints** (`server/index.ts`) — `POST /auth/register`,
  `POST /auth/login` (both rate-limited to 10 attempts/min per client IP,
  independent of the upgrade limiter), `POST /auth/logout`, `GET /auth/me`.
  `AUTH_REGISTRATION=off` closes self-registration after onboarding.
- **Auth-aware gates** (`server/auth.ts`) — registering the first user turns
  authentication on: the `/health` `testing` block then requires a login
  session or the relay token; `/testing/clear` requires an **admin** login
  (the relay token remains the operator master key); and on token-protected
  relays a session token satisfies the `/agent` WebSocket gate, so testers
  never need the shared secret. With zero users and no relay token, nothing
  changes — the plug-and-play internal mode is preserved.
- **Web account bar** (`src/components/AccountBar.tsx`) — login/registration
  form on the testing panel (register-first flow when no accounts exist,
  labeled 注册第一个账号（管理员）), logged-in identity chip with role and
  logout. Logging in adopts the account name as the Tester ID so QA stats tie
  to the account, refreshes the dashboard immediately, and the session token
  automatically rides the health poll, clear requests, and the `/agent`
  WebSocket (`src/lib/auth.ts`). When stats are locked, the panel explains
  instead of showing an empty dashboard, and clear buttons disable for
  non-admins.

## 2026-07-04 — Testing admin panel: clear per tester / per session / all, dashboard extraction

161 tests green (5 new), tsc/eslint/prettier clean, production build verified,
endpoint auth smoke-tested live.

### Added

- **`POST /testing/clear`** (`server/index.ts`, `server/metrics.ts`) — the QA
  stats were append-only; conversations could be viewed and exported but never
  removed. Three scopes: `tester` (aggregates + transcript drilldown + session
  replays for one `testerKey`), `session` (one completed session, keeping the
  owning tester's lifetime traffic counters), and `all` (everything including
  the timeline buckets). Clears apply to memory and to the durable history
  file, which is rewritten atomically (write-then-rename) on the same
  serialized queue as appends so a clear can't interleave with a session
  summary landing. Access follows the same rule as viewing the stats: open on
  token-less internal relays, token-required (query or Bearer) once
  `RELAY_AUTH_TOKEN` is set. Clearing a tester with a still-open live session
  leaves the voice session running — it just stops being tracked.
- **Admin controls on the web testing panel** — 清除全部 in the panel header,
  清除此测试员 beside the conversation drilldown, 删除会话 beside the session
  replay export. All destructive buttons use a two-step arm/confirm (first
  click arms for 4 s, second executes) instead of a blocking dialog, refresh
  the dashboard immediately via the new `refreshHealth`, and surface a notice
  when the relay refuses (missing token).

### Changed

- **Testing dashboard extracted from `App.tsx`** into
  `src/components/TestingAdminPanel.tsx` (~430 lines moved). `App.tsx` drops
  from 925 to ~420 lines and now only composes panels; the tester-lookup
  helper is shared via `currentTesterSnapshot` in `src/lib/utils.ts` instead
  of duplicated. Vite dev proxy forwards `/testing` alongside `/health`.

## 2026-07-04 — Review sweep: statistics-framework hardening, wake-scoring parity, client races

Full-project review (relay, shared modules, web client) with fixes applied
together: 156 tests green (16 new), tsc/eslint/prettier clean, production
build verified.

### Security

- **Testing stats on `/health` are token-gated** — the new QA block carries
  tester IPs, regions, and full chat transcripts, and `/health` is
  unauthenticated by design. When `RELAY_AUTH_TOKEN` is set, the `testing`
  block is now included only for callers presenting the token (`?token=…` or
  `Authorization: Bearer …`, timing-safe compare in
  `server/auth.ts testingStatsAuthorized`); liveness fields stay open so the
  one-curl deployment check keeps working, and the open no-token internal mode
  is unchanged. The web HUD sends its stored token with the health poll, so
  the dashboard works on protected relays.

### Fixed

- **Tester accounting under load** (`server/metrics.ts`) — creating tester
  #51 while 50 were busy evicted the just-created record (trim ran before the
  session was marked active), which orphaned the session in the active map
  forever and dropped its completed summary. Trim now runs after activation,
  `endTesterSession` removes the session unconditionally and builds the
  summary from identity denormalized onto the session, and
  `AgentSessionController.close()` settles the stats in a `finally` so a
  provider close failure can't leave a phantom active session.
- **Durable history replay** (`server/metrics.ts`) — the loader counted the
  file's trailing newline as a line (silently losing the oldest retained
  session at the cap) and one corrupt line (partial write from a crash)
  discarded every session recorded after it. Blank lines are filtered before
  the cap slice and each line parses in its own try/catch. The append path is
  now async (serialized queue) instead of `appendFileSync` inside the
  WebSocket close handler, and a file grown past 4× the cap is compacted at
  startup via write-then-rename.
- **Wake-word scoring parity** (`server/testing-evaluator.ts`) — the
  evaluator's private regex accepted only literal "max"/"麦克斯" while the live
  gate accepts the full variant list ("mack", 马克斯, 迈克斯, …), so
  correctly-gated sessions scored as deterministic wake-word failures in the
  exact campaign built to catch regressions. It now calls
  `containsWakePhrase` from `shared/wake.ts` (which also stops counting
  false friends like 麦克斯韦). Negated safety phrasing ("don't speed up",
  不要看手机) no longer trips the unsafe-advice check.
- **Rider utterances no longer merge in the drilldown**
  (`server/providers/doubao.ts`) — rider transcripts were only ever emitted
  non-final, so two separate utterances with no agent turn between them
  (exactly the suppressed-reply case) merged and destroyed the earlier text
  in the tester chat history. `AsrEnded` now flushes the accumulated turn as
  a final rider transcript, once per turn.
- **Guided-demo hazard injector leak** (`server/providers/mock.ts`) — turning
  the guided tour off during its ADAS chapter left alerts firing every 5 s;
  the injector is now stopped and, if hands-free is still running, restarted
  at the normal per-scenario cadence.
- **Event validation gaps** (`shared/events.ts`) — `hazard.alert`
  threat/direction are validated against the canonical catalogs (new
  `ADAS_THREATS`/`ADAS_DIRECTIONS` exports); `session.started` builds a
  sanitized capabilities object instead of blind-casting the record; numeric
  Open-Meteo `is_day: 0` no longer renders night as day; `session.memory`
  destination is clamped by code point to the shared 64-char cap.
- **Session language no longer thrashes** (`shared/session.ts`) — one short
  Latin token ("OK", "yes") flipped a Chinese session's prompt and TTS voice
  to English until the next Han turn; the preference now switches to English
  only on distinctly English speech. 风格 (style) and 中风 (stroke) no longer
  classify as weather; memory-snapshot destinations truncate by code point so
  a surrogate pair can't be bisected into the prompt.
- **Web client races** (`src/`) — a second Space press/button click during
  the multi-await hands-free startup now stops the session instead of
  launching a parallel start (the old path inverted the rider's intent and
  double-sent `audio.start`); `releaseMic` during an in-flight mic setup no
  longer resurrects a live MediaStream and AudioContext nobody will stop
  (stuck mic indicator); the WebSocket message handler gained the same
  stale-socket guard as close/error so a superseded session can't play PCM
  into the new one; the playback context is created inside the user gesture
  (before the location/socket/permission awaits) so Safari doesn't mute the
  first reply; barge-in status ("已打断 Max") only shows when agent speech was
  actually cut; a frames-only metric no longer zeroes the latency readout;
  empty PCM frames can't resurrect a closed AudioContext; restored transcript
  rows re-derive a missing `language` instead of rendering Chinese as "EN";
  clearing the Tester ID field mid-edit no longer burns the tester's stats
  continuity on reload.

### Changed

- Health polling pauses while the tab is hidden and refreshes immediately on
  return; dropped-frame stats update at most once a second during reconnect
  backoff (was one render per 20 ms frame); a pending reconnect timer is
  cleared once a connection opens; the five duplicated settings-persistence
  blocks in `useHelmetAgent` collapsed into one `persistSettings()` helper.

### Tests

- New: `tests/testing-history.test.ts` (trailing-newline cap, corrupt-line
  resilience, startup compaction — fresh module import per case). Extended:
  auth (`testingStatsAuthorized`), metrics (gated `/health`, 51-concurrent-
  tester accounting), evaluator (live-gate wake variants, 麦克斯韦 false
  friend, negated advice), events (unknown threat/direction, capabilities
  sanitization, numeric `is_day`, destination clamp), session (language
  stickiness, 风格/中风).

## 2026-07-03 — Roadmap: wake-chain cap, mid-ride location, live captions, event validation

The five improvements queued by the morning's review, implemented together:
132 tests green (17 new), tsc/eslint clean.

### Added

- **Mid-ride location updates** (`location.update` client event) — the
  session-start coordinates went stale fast on a moving bike, so the "live"
  weather was for the start point. The web HUD now watches geolocation while
  hands-free is active and sends throttled updates (≥60 s apart, ≥250 m of
  movement); the relay validates them (`server/session-controller.ts`), keeps
  the periodic weather refresh pointed at the current position, and refetches
  immediately when the rider has moved ≥20 km (`approxDistanceKm` in
  `shared/ride.ts`). Native clients speak the same protocol; wiring their
  location watchers is follow-up work.
- **Live agent captions** (`server/providers/doubao.ts`) — each Doubao TTS
  sentence now streams a non-final agent `transcript` event, so captions appear
  while Max is speaking instead of all at once at reply end. All three clients
  already merge non-final items in place and the TtsEnded flush finalizes the
  entry, so no client changes were needed (native TTS gates on
  `useBrowserSpeech ?? final`, which partials never set).
- **Shared event validation** (`shared/events.ts`) — `validateAgentEvent`
  admits a relay event only when every field the clients dereference is
  present and well-typed, sanitizes optional numerics (a missing hazard TTC
  becomes 6 s instead of NaN), and ignores unknown event types so older
  clients tolerate newer relays. The web client now validates instead of
  blind-casting `JSON.parse(...) as AgentEvent`.

### Changed

- **Wake follow-up window is now capped** (`shared/wake.ts`
  `WAKE_FOLLOWUP_MAX_CHAIN_MS`) — the 12 s window still slides on every turn
  inside it, but never extends past 60 s after the last explicit "Max".
  Previously any speech that produced a turn at least every 12 s (passenger
  chatter, intercom) kept the agent answering everyone indefinitely.
- **Wake suppression is now a fast path** — once a turn is decided
  unaddressed, the reply-stream frames (chat tokens, TTS sentences, voice
  audio) are dropped before any JSON parsing. Doubao synthesizes the full
  reply regardless (the protocol exposes no cancel), but the relay does no
  work on it. Suppressed turns also end with a quiet return-to-"listening"
  status instead of the misleading "TTS 未返回音频，浏览器备用" warning, and no
  longer emit latency telemetry (both pre-existing noise).

### Tests

- New end-to-end wake-gating suite (`tests/doubao-wake.test.ts`) driving the
  provider through a mock upstream: unaddressed suppression (no audio, no
  transcript, no telemetry, clean status), addressed reply with streamed
  captions, follow-up-without-name, the 60 s chain cap, a barge-in regression
  for yesterday's fallback-timer fix, and distance-gated weather refetch on
  `location.update`. Plus validator coverage (`tests/events.test.ts`) and
  `location.update` parsing in `tests/websocket.test.ts`.

## 2026-07-03 — Bug sweep: barge-in turn state, hot-mic teardown paths, intent/wake accuracy

A four-track review (relay, web, shared logic, native clients) with every
finding verified against the code before fixing. TypeScript: 115 tests green,
tsc/eslint clean; Android compiles; the iOS edits are parse-checked (no Xcode
on this machine — needs a build + device pass).

### Fixed — relay

- **Barge-in corrupted the next turn** (`server/providers/doubao.ts`) — a new
  rider turn (`AsrInfo`) reset the latency anchors but not the pending reply:
  the previous turn's TTS-fallback timer stayed armed, fired mid-turn, spoke
  the stale reply via browser speech, and set `fallbackSpoke` — silently
  dropping ALL of the new turn's real Doubao audio. The turn reset now clears
  the timer, flushes a partially spoken reply to the transcript (without
  re-speaking), and resets the pending text/audio flags.
- **Doubao error frames were unreadable** (`parseDoubaoFrame`) — `ErrorInformation`
  (0b1111) frames use a different layout (code + payload, no session-id
  section), so parsing them with the standard layout always threw and the real
  error (auth/quota/protocol) was reduced to a cryptic status. They now parse
  into `errorCode` + payload, log at error level, count as upstream failures,
  and reach the client as a proper `error` event.
- **Duplicate StartSession after in-place reconnect** — the `ConnectionStarted`
  handler suspends on the weather fetch and then checked the shared `upstream`
  variable, so a stale continuation from a dropped socket could double-send
  `StartSession` on the replacement connection. Handlers now verify they still
  own the current socket.
- **Compressed frames now rejected up front** with a descriptive error instead
  of failing at `JSON.parse` on every frame; **client-abort during handshake**
  no longer counts as an upstream failure on `/health`; **TTS sentence dedupe**
  compares against the previous sentence instead of `includes()` over the whole
  reply (which dropped legitimately repeated text); **per-chunk status spam**
  (one "thinking"/"speaking" status per token/audio chunk) coalesced to one per
  transition; **`PORT`** is now bounded like every other numeric env var
  (`PORT=""` used to bind a random port); **mock provider** cancels its staged
  turn timeouts on `audio.stop` (they used to report "speaking/listening" up to
  2.15 s after the mic stopped).

### Fixed — web

- **Idle-close (4001) left the mic hot** (`useHelmetAgent.ts`) — the branch
  reset the UI but not `transmittingRef`/the track, so the mic kept capturing
  and every 20 ms frame burned a dropped-frame state update (~50 HUD re-renders
  per second) until the rider toggled hands-free. Both the idle-close and the
  reconnect-exhausted branches now run `stopMic()` (the exhausted branch also
  left the mic button stuck on "结束免提").
- **Double-start leaked a live mic** (`useMicCapture.ts`) — two rapid start
  triggers (double Space press / double-click) both passed the null-ref check
  and both called `getUserMedia`; the loser's MediaStream was never stopped
  (browser mic indicator stayed on) and both worklets streamed duplicate frames,
  garbling ASR. Setup is now a shared in-flight promise.
- **Duplicate agent finals restarted speech** — `speak()` begins with
  `speechSynthesis.cancel()`, so a duplicate final mid-utterance audibly
  restarted the reply; speak now applies the same 8 s dedupe the transcript
  already used. Also: malformed `hazard.alert` TTC no longer flash-dismisses
  the safety banner (`NaN` timeout fired immediately); a hazard while hands-free
  is off no longer wedges the caption at "Max 回答中"; a superseded socket's
  `error` event no longer flips the fresh session to "degraded"; the "switching
  voice…" status resolves when no session restart happens; transcript
  persistence is debounced (was a synchronous localStorage write per partial
  ASR revision).

### Fixed — shared logic

- **Emergency intent missed the most common crash phrasings** (`shared/session.ts`)
  — 摔倒/车祸/受了伤/fell/hurt/injured/accident now escalate; previously a rider
  saying 我摔倒了 got casual-mode handling.
- **Intent keywords matched inside unrelated words** — "rain" in **train**,
  "tire" in **tired**, "eta" in **details**, "wind" in **window**, 风 in 麦克风
  all misclassified; Latin keywords are now whole-word and 风 excludes 麦克风.
  Navigation now outranks weather for mixed asks.
- **Garbage destinations stuck in memory** — 到/回 are everyday verb
  complements (听到/迟到), so 我听到异响 set `目的地：异响` in the prompt for
  the rest of the ride. Destination capture now only runs on navigation-shaped
  turns, stops at fullwidth punctuation, and caps English places at the phrase
  instead of a mid-word 28-char cut.
- **Stale emergency snapshot pinned emergency verbosity** — a settings toggle
  hours after 报警 restored command-style replies while parked; restore now
  re-derives verbosity from the current ride mode only.
- **Wake word fired inside 马克思主义 (Marxism) and 麦克斯韦 (Maxwell)** — both
  false friends are excluded before matching (`shared/wake.ts`), each previously
  opened the 12 s answer-everything window.
- **Outgoing FPS was inflated by one** (`shared/audio.ts`) — the window's anchor
  frame contributes no elapsed time but was counted in the rate (a true 50 fps
  reported 51); the old test pinned the buggy value and has been corrected.

### Fixed — native clients

- **Android: malformed relay URL crashed the app** — the free-text server
  address reached `Request.Builder().url()` inside a coroutine with no handler;
  a scheme-less or blank URL now degrades with 中继地址无效 instead of killing
  the process (iOS already guarded its parse).
- **Both: ending hands-free during a settings-change restart resurrected the
  session** — the 150 ms deferred reconnect wasn't cancellable and clobbered
  `intentionalClose`, opening a zombie session (with its own reconnect loop)
  after `stop()`. The deferred reconnect is now cancelled by `stop()` and
  re-checks `handsFree`.
- **Both: idle-close (4001) left the mic, audio route, and "listening" orb
  alive indefinitely** — native clients now end hands-free entirely on 4001,
  mirroring the web fix.
- **iOS: mic frames could be delivered ahead of `session.start`** —
  URLSession queues sends while connecting, so restart-window frames violated
  the handshake order; frames are now gated on the same `socketOpen` flag
  Android uses.

### Tests

- +10 regression tests: crash-phrasing and keyword-collision intent cases,
  verb-complement destination cases, the stale-emergency restore, wake-word
  false friends, true-FPS at the real 20 ms cadence, Doubao error-frame
  parsing, and compressed-frame rejection.

## 2026-07-02 — Web: transcript fills the gap beside the status column

### Fixed

- **Huge dead space between the helmet panel and the transcript** (`src/styles.css`)
  — the auto-fit change capped the helmet panel's height, but the grid's first
  row was still as tall as the much longer status column and the transcript
  spanned full-width _below_ it, leaving up to ~1000 px of empty page between
  the start button and the conversation. The grid now uses named areas: helmet
  and transcript stack in the left column while the status column spans both
  rows, and the transcript row flexes to absorb the leftover height (message
  list scrolls inside it, cards keep natural height via `align-content: start`).
  Single-column layouts (≤900 px) stack helmet → status → transcript as before,
  with the list's height cap restored there.

## 2026-07-02 — Roadmap sweep: watchdog, upstream self-healing, memory continuity, native parity

Six improvements from the post-review roadmap, focused on making live sessions
self-maintaining (leaked slots reclaimed, dropouts healed in place, memory kept
across restarts) and on closing the remaining web ↔ native feature gaps.

### Added

- **Relay session watchdog** (`server/watchdog.ts`, `RELAY_HEARTBEAT_MS`,
  `RELAY_IDLE_TIMEOUT_MS`) — the relay now pings every `/agent` client and
  terminates half-open links that stop ponging (a phone that lost signal used to
  hold its Doubao upstream slot forever), and closes sessions with no client
  traffic for the idle window (default 10 min) so a forgotten tab releases its
  slot too. Idle closes use the new shared close code **4001**
  (`IDLE_CLOSE_CODE`); web, iOS, and Android all treat it as intentional and
  stay offline instead of auto-reconnecting (which would defeat the timeout).
- **Doubao upstream self-healing with context replay** (`server/providers/doubao.ts`)
  — when the upstream socket drops mid-session, the relay now reconnects it in
  place (3 attempts, 0.5/1/2 s backoff) and replays the full persona plus the
  live session memory with a 会话恢复 addendum telling the agent it's the same
  conversation — dropouts become a status blip instead of a lost session. Only
  after retries are exhausted does it fall back to bouncing the client socket.
  Also fixed: a failed Doubao handshake (`unexpected-response`) used to leave
  the upstream stuck in CONNECTING forever; the request is now destroyed so the
  close/retry path runs.
- **Session memory across restarts** (`shared/agent.ts` `SessionMemorySnapshot`,
  `shared/session.ts` `restoreSessionMemory`) — voice/personality/mode toggles
  restart the relay session, which used to wipe the agent's short-term memory.
  All three clients now echo the last `session.memory` event back in
  `session.start`; the relay validates the snapshot (enums, destination length)
  and re-derives the response mode from the current ride mode. Covered by
  parser and restore tests.
- **Relay metrics on `/health`** (`server/metrics.ts`) — active/total sessions,
  rejected upgrades, upstream failures and in-place reconnects, TTS-fallback
  count, and watchdog closes, so the Lightsail deploy can be checked with one
  curl. Counters reset with the process; `uptimeSec` says when that was.
- **iOS/Android: ride-intelligence panel** — the settings sheet now surfaces the
  live weather (temperature, condition, wind, risk level, advice), route phase,
  speed, battery, and the session-memory chips (language, response mode, last
  intent, destination) that both clients already parsed but never displayed —
  reaching web-HUD parity.
- **iOS/Android: guided demo ride** — both native clients can now toggle the
  mock provider's scenario tour (`demo.guided`), shown only when the relay
  reports the mock provider, and re-send it when a fresh session opens —
  matching the web behavior.

### Docs

- `.env.example` documents `RELAY_HEARTBEAT_MS` / `RELAY_IDLE_TIMEOUT_MS`; the
  README client-resilience section covers the watchdog, upstream self-healing,
  memory continuity, and the `/health` metrics object.

### Follow-up (same day)

- **`/health` trailing-window rates** (`server/metrics.ts`) — a per-minute
  snapshot ring buffer adds a `metricsWindow` object (counter deltas over the
  trailing 15 min, window shrinks gracefully right after startup), so one curl
  distinguishes "failed a lot last month" from "failing right now".
- **Android: mic survives transient capture glitches** (`MicStreamer.kt`) — a
  single `AudioRecord.read()` returning 0 used to end capture for the rest of
  the session; empty reads now back off briefly (~0.5 s budget) and error codes
  get one in-place stop/startRecording recovery before giving up.
- **Startup log duration display** — sub-minute idle timeouts printed as
  "0 min"; durations under a minute now print in seconds.
- **Live verification pass** — end-to-end WebSocket smoke test against the
  running relay (session start, memory-snapshot echo, watchdog idle close 4001
  with courtesy status, metrics counters) plus manual browser and iOS-simulator
  runs: mock conversation, ADAS banners, per-turn telemetry, memory chips
  surviving a voice-switch restart, the new iOS 骑行情报 panel with live relay
  data, and the native 巡游 guided tour advancing scenarios.
- **Android emulator pass + settings-sheet scroll fix** (`ui/AgentScreen.kt`) —
  the same live verification on the Android emulator (session against the local
  relay, ADAS banners, 骑行情报 panel, 巡游 tour advancing 通勤 → 横风, memory
  chips surviving a voice-switch restart). The pass surfaced a real bug: the
  settings bottom sheet's content column wasn't scrollable, so on short or
  landscape screens (tablets) the 巡游 row and the whole 诊断 card were simply
  unreachable — the sheet now scrolls vertically.

## 2026-07-02 — Session-resilience sweep across relay, web, iOS, and Android

A cross-platform review pass: every confirmed finding is a session-lifecycle or
audio-ordering bug rather than a feature gap — a zombie relay session after an
upstream drop, a wake lock that never came back, agent audio lost around
permission prompts, and mic audio that could outrun the session handshake.

### Fixed

- **Relay: dead Doubao upstream left a zombie session** (`server/providers/doubao.ts`)
  — when the upstream socket dropped mid-session, the relay kept the client
  connection open even though the provider can never be restarted on it
  (`start()` runs once per session): the rider's mic kept streaming into the
  pending buffer forever and nothing recovered without a page refresh. The relay
  now closes the client socket (1011) when the upstream dies, so every client's
  existing backoff reconnect rebuilds a fresh session (`session.start` +
  `audio.start`) automatically. Regression test included.
- **Web: screen wake lock was never re-acquired** (`src/hooks/useHelmetAgent.ts`)
  — the browser auto-releases the Wake Lock whenever the tab is hidden, but the
  released sentinel was kept, so the `visibilitychange` re-acquire path saw a
  "held" lock and never requested a new one; after the first backgrounding the
  screen could lock mid-ride. The sentinel now clears itself on the lock's
  `release` event, letting the re-acquire logic actually run.
- **iOS: agent audio dropped before the mic engine started** (`ios/…/PcmPlayer.swift`,
  `AgentSession.swift`) — `PcmPlayer.play()` discarded PCM while the shared
  `AVAudioEngine` wasn't running, and the engine only starts after the async
  mic-permission grant — so the agent's opening words during the first-launch
  permission dialog were silently lost. Early PCM is now held in a bounded
  (~5 s) buffer, flushed once `MicStreamer` starts the engine; barge-in and
  release clear it.
- **Android: mic frames could reach the server before `session.start`**
  (`android/…/AgentSession.kt`) — `onFrame` sent PCM without checking that the
  socket was open, and OkHttp buffers pre-open sends, so audio captured while
  the socket was still connecting was flushed _ahead of_ the `session.start` /
  `audio.start` that `onOpen` enqueues (the web client already drops such
  frames). A `@Volatile socketOpen` gate now only admits frames after the
  handshake events are queued; `webSocket` itself is also `@Volatile` for the
  mic-thread read.
- **Relay: stale pre-session mic audio replayed after mute** (`server/providers/doubao.ts`)
  — frames buffered while the upstream session was still starting were kept
  after `audio.stop`, so a later `SessionStarted` flushed audio from a mic
  stream the rider had already ended. The buffer is cleared on `stopAudio`.
  Regression test included.
- **Mock: telemetry `totalMs` grew without bound** (`server/providers/mock.ts`)
  — it reported time since `audio.start` rather than a per-turn total, so the
  HUD's 总计 reading climbed into the hundreds of seconds over a demo. Now the
  per-turn sum, matching the live path's semantics.
- **Relay: minor status/telemetry polish** (`server/providers/doubao.ts`) —
  `AsrEnded` no longer claims "豆包回复已完成" (it now reports ASR completion),
  and turns that finish via the browser-TTS fallback emit `telemetry` too.

### Docs

- README client-resilience section documents the upstream-death recovery path
  and the wake-lock re-acquire behavior.

## 2026-07-01 — Web auto-fit, weather/audio startup fix, relay limiter hardening

A review pass with three focused fixes: the web HUD always shows the start
button, the live path no longer clips the rider's opening words, and the per-IP
rate limiter behaves correctly (and safely) behind the production reverse proxy.

### Fixed

- **Web: start button always visible (auto-fit cockpit)** (`src/styles.css`) —
  the helmet panel shared a CSS grid row with the much taller status column and
  was stretched to match it, pushing the mic/start button ~1200 px down (below
  the fold on any laptop). The grid columns now top-align, and the helmet panel
  takes a viewport-relative height (`clamp` on `100dvh`) with a `minmax(0, 1fr)`
  helmet row so the helmet letterboxes/shrinks and the button stays on screen on
  load — verified across desktop, short-laptop, and mobile widths, with a
  `max-height` media query for very short viewports.
- **Live path dropped the rider's first words** (`server/providers/doubao.ts`) —
  `start()` awaited the Open-Meteo fetch (up to 4 s) _before_ opening the Doubao
  connection, so the ~5 s pre-session window outlasted the 3 s pending-audio
  buffer and the opening utterance was clipped. The weather fetch now runs
  **concurrently** with the connection handshake and only gates `StartSession`
  (so live weather still lands in `system_role`), and the pending-audio buffer is
  sized to 5 s. Net: ~5 s → ~4 s startup with the buffered audio fully retained.
- **Rate limiter collapsed / was spoofable behind the proxy** (`server/auth.ts`,
  `server/config.ts`) — two problems in the documented Caddy/Lightsail topology:
  (1) with `RELAY_TRUST_PROXY=off` every client counted as the proxy's socket
  address, turning the per-IP limit into a single global bucket that could lock
  all riders out at once; (2) even with trust on, `clientAddress` read the
  _leftmost_ `X-Forwarded-For` entry, which the client can forge. The relay now
  reads the real client IP `RELAY_TRUSTED_PROXY_HOPS` entries from the **right**
  (default 1 = single Caddy), warns at startup when the Doubao backend runs with
  the limiter on but proxy trust off, and prints the resolved proxy-trust state.
- **Rate limiter is now a true sliding window** (`server/auth.ts`) — it had reset
  fully every 60 s (a fixed window allowing a ~2× burst across the boundary)
  despite every doc calling it "sliding." Replaced with a sliding 60 s timestamp
  log, so the implementation finally matches the documentation.

### Added

- **First `createDoubaoProvider` session tests** (`tests/doubao-session.test.ts`)
  — cover the previously-untested live path with a mock upstream socket and a
  gated weather fetch: the connection opens concurrently with the fetch,
  `StartSession` waits for and folds in the weather, and mic frames buffered
  during startup are flushed rather than dropped.
- **Relay proxy/limiter tests** (`tests/auth.test.ts`) — right-anchored
  `X-Forwarded-For` parsing (including spoofed-leftmost and multi-hop), trust-off
  ignoring the header, and sliding-window partial-expiry behaviour.
- **`RELAY_TRUSTED_PROXY_HOPS`** — number of trusted reverse-proxy hops (default
  1); only consulted when `RELAY_TRUST_PROXY=on`.

### Docs

- `.env.example` and the README relay-security section document
  `RELAY_TRUST_PROXY` / `RELAY_TRUSTED_PROXY_HOPS`, the proxy-collapse caveat, and
  the sliding window; the README weather and client-resilience notes now cover the
  concurrent startup fetch and the auto-fit HUD.

## 2026-06-10 — Hardening & roadmap sweep

One pass over the improvement backlog: relay security, fresher ride context,
debuggable server, and quality-of-life features across all three clients.

### Added

- **Relay security** (`server/auth.ts`) — the `/agent` WebSocket upgrade can now
  require a shared token (`RELAY_AUTH_TOKEN`, sent as `?token=…`; constant-time
  compare), enforce a browser Origin allowlist (`RELAY_ALLOWED_ORIGINS`), and
  rate-limit upgrade attempts per client IP (`RELAY_CONN_PER_MINUTE`, sliding
  window). All three layers are optional so the local demo stays plug-and-play;
  running `VOICE_PROVIDER=doubao` without a token logs a startup warning. The web
  HUD picks the token up once from `?token=…` in the page URL and remembers it;
  iOS/Android get a 认证令牌 field in Settings.
- **Mid-ride weather refresh** — live sessions re-fetch Open-Meteo on an interval
  (`WEATHER_REFRESH_MS`, default 10 min) and push the update to the HUD, so a long
  ride no longer shows the session-start snapshot. (The Doubao system prompt is
  fixed per session; the agent's own context freshens on the next session.)
- **Structured per-session server logging** (`server/logger.ts`) — timestamped,
  level-filtered (`LOG_LEVEL`) lines tagged with a short session id cover the
  whole relay lifecycle: connects/rejections, Doubao session state, turn
  telemetry, TTS fallbacks, weather refreshes, errors.
- **Guided demo ride** — a `demo.guided` client event makes the mock provider
  tour every scenario automatically (commute → wind → fuel → group → ADAS →
  emergency, ~14 s per chapter) with HUD context, weather, and hazards following
  along; the web HUD gets a ▶ 巡游 toggle next to the scenario strip (mock
  provider only).
- **Transcript persistence** — web (localStorage), iOS (UserDefaults), and
  Android (SharedPreferences) keep the most recent 200 conversation turns across
  restarts, with a 清空 (clear) action.

### Changed

- **Helmet visual reflects fused hazard** — the helmet ring/glow on all three
  clients now fuses ride-mode hazard, weather risk, and active ADAS alerts:
  amber for caution, red with an urgent ring pulse for critical, overriding the
  turn-state palette; the caption calls the danger out first.
- **Adaptive TTS-fallback timeout** — the wait for Doubao audio before the
  browser-speech fallback starts from `TTS_FALLBACK_MS` (default 1800 ms) and
  adapts upward to 1.5× the previous turn's measured first-audio latency, so
  slow links stop triggering spurious fallbacks.
- **Wake word handles CJK edge cases** (`shared/wake.ts`) — NFKC folding
  (fullwidth `Ｍａｘ`), Han↔Latin boundary splitting (`max今天路况`), and the
  Chinese name variants now match inside unspaced Han runs
  (`麦克斯今天天气怎么样`); new unit tests cover all three classes.
- **Web client refactor** — the 1,500-line `src/main.tsx` is split into focused
  modules with no behavior change: `hooks/useHelmetAgent` (session brain),
  `hooks/useAudioPlayback`, `hooks/useMicCapture`, `lib/constants`, `lib/speech`,
  `lib/utils`, `lib/persistence`, `types.ts`, and `App.tsx`; `main.tsx` is now
  just the bootstrap.

### Docs

- `.env.example` documents the new relay-security and session-behaviour knobs;
  the README Next Steps list drops everything shipped here (including the stale
  "add a wake word" item — it already shipped earlier).

## 2026-06-10 — Helmet centerpiece & unified settings

Follow-up to voice mode: the centerpiece is now the **brand helmet** instead of
the abstract orb, and every setting lives in one place again.

### Changed

- **Android: control icons match iOS** — the start / mute / end buttons now use
  Material vector icons (`Mic` / `MicOff` / `Close`, via `material-icons-extended`)
  instead of emoji glyphs, so the microphone matches iOS's SF Symbol `mic.fill`.

- **iOS & Android: helmet centerpiece** — the glowing orb is replaced by the
  brand helmet (shell + chin + visor + status dots), ported from the web
  `HelmetVisual` SVG and drawn natively (a small SVG-path parser feeds SwiftUI
  `Path` / Compose `Path`). The state-tinted halo still breathes with the turn
  state and ripples with the rider's voice, and the visor glows while Max listens
  or speaks. Tapping the helmet toggles hands-free.
- **Unified 设置 (Settings) sheet** — the gear now opens a single settings sheet
  with everything that briefly went missing: **语音** (声音 / 语气 / 模式),
  **连接** (语音中继地址 server address + 信任自签名证书 trust toggle),
  **演示场景** (demo scenarios), and **诊断** (延迟 latency, telemetry, 导出日志
  export, raw status). The separate developer-panel long-press gesture is gone —
  nothing is hidden anymore.

### Fixed

- **Helmet glow no longer clips** — the reactive halo is clamped to the canvas so
  its radial gradient fades fully to transparent before the edge; growing the glow
  no longer shows hard rectangular cuts at the top and bottom.
- **Transcript export is shareable from Settings** — on iOS the 导出日志 share
  sheet is now presented from the settings sheet (it was attached to the main
  screen, so it couldn't open while Settings was up). The JSON transcript can be
  AirDropped / saved / mailed for review from both clients.

### Docs

- **Refreshed screenshots** — the iOS and Android README galleries now show the
  voice-mode helmet (idle, live session, captions, and the unified 设置 sheet)
  instead of the old data-dense HUD; stale ring/HUD wording updated to match.

## 2026-06-10 — Voice mode

A ground-up redesign of the iOS and Android main screens into a "pure voice
mode" in the spirit of ChatGPT's voice mode: a dark, state-tinted glow with one
big animated orb at the center, a single status caption, and minimal controls.

### Changed

- **iOS & Android: pure voice-mode screen** — the data-dense HUD is replaced by a
  glowing **voice orb** that breathes with the turn state (faster while thinking),
  swells with the rider's voice level, and shows a rotating shimmer while Max
  thinks. Tapping the orb toggles hands-free. Below it sits one status caption and
  a minimal control row: a single **开始** mic button when idle, or **静音 / 结束**
  while live. (`ios/.../UI/AgentScreen.swift`, `android/.../ui/AgentScreen.kt`)
- **Optional captions (字幕)** — the conversation transcript is hidden by default
  for the clean look and revealed on demand as a rolling overlay under the orb,
  matching ChatGPT's optional captions.
- **Settings as sheets** — rider preferences (gear) and the developer panel
  (wrench, shown only in developer mode) now open as bottom sheets / detents
  instead of inline cards, keeping the main screen empty. Developer mode is still
  toggled by long-pressing the top status pill. The ADAS hazard banner still pins
  to the top on every screen.
- **New: mid-session mic mute** — a real mute that withholds rider audio while
  keeping the relay open so Max can keep speaking (`AgentSession.toggleMute()` on
  both clients).

## 2026-06-10 — Relay hardening, HUD polish and production-clean mobile screens

Relay hardening, web HUD accessibility/design polish, an iOS mic-tap fix, and a
production-clean redesign of the iOS and Android main screens.

### Changed

- **iOS & Android: production-clean main screen** — the HUD now shows only what a
  rider needs: brand header with connection dot, ADAS hazard banner, a larger hero
  ring (210 dp), a glance strip (速度 · 风险 · 天气 · 电量 with risk/weather advice
  when elevated), a chat-bubble conversation view, and a pill hands-free button.
  Rider preferences (声音 / 语气 / 模式) moved behind a gear button.
  (`ios/.../UI/AgentScreen.swift`, `android/.../ui/AgentScreen.kt`)
- **iOS & Android: test settings hidden behind a developer panel** — relay URL,
  the self-signed trust toggle, demo scenarios, latency telemetry, raw status
  text, and transcript export now live in a `开发者模式` panel revealed by
  **long-pressing the Max logo** (persisted across launches, with haptic
  feedback; the header subtitle shows `· 开发者模式` while enabled). Production
  builds look clean by default but every demo control is still reachable on any
  build. (`MainViewModel.swift` / `MainViewModel.kt` hold the persisted flag.)
- **iOS & Android theme refresh** — borderless 16 dp-radius cards on a soft
  elevated surface, capsule chips, rounded brand type (iOS), and the same
  `--muted` legibility bump as the web (`#99AAA8 → #A7B8B6`).
  (`HudTheme.swift`, `theme/Theme.kt`)

### Fixed

- **iOS mic tap leak on engine start failure** — in `MicStreamer.start()`, if
  `engine.start()` threw after the input tap was installed, `running` stayed false so
  `stop()` early-returned and never removed the tap; the next `start()` would install
  a second tap on the same bus and crash. The tap (and converter/pending buffer) are
  now cleaned up before the error is rethrown. (`ios/MaxHelmet/Agent/MicStreamer.swift`)

### Changed

- **Doubao relay hardening** (`server/providers/doubao.ts`):
  - `extractTextFields` now has a recursion depth limit (8), so a deeply nested
    upstream JSON payload can no longer overflow the stack. Regression-tested in
    `tests/doubao-frame.test.ts`.
  - Upstream JSON payloads larger than 1 MB are rejected before parsing.
  - The pre-session mic buffer (`pendingAudio`) is capped at 150 frames (3 s);
    oldest frames are dropped first, so a session that never becomes ready cannot
    grow it without bound.
  - Voice audio is no longer relayed to a client whose socket write buffer exceeds
    4 MB (backpressure guard — frames are dropped instead of queueing in server memory).
- **Web HUD design & accessibility** (`src/styles.css`):
  - Keyboard-visible focus ring (`:focus-visible`) on all buttons/inputs/links —
    previously no interactive element had a visible focus state (WCAG 2.4.7).
  - ADAS hazard direction chip is larger and bolder (1.25 rem / 800) so the
    direction dominates the banner in safety-critical moments.
  - `--muted` lightened `#99aaa8 → #a7b8b6` for better label legibility outdoors.
  - Transcript list scrolls smoothly; `prefers-reduced-motion` now also disables
    the visor visualizer bar transitions, message hover transition, and smooth scroll.

## 2026-06-08 — Audio fixes on every client and a "Max" wake word

Audio fixes across all clients, plus a "Max" wake word on the live agent.

### Changed

- **ADAS now fires on the live Doubao path, not just mock** — extracted the hazard
  injection into a shared `server/hazard-injector.ts` used by both providers. The
  Doubao provider injects the simulated hazards when the **ADAS scenario** is selected
  (other scenarios stay uninterrupted), so the alerts "happen" with the real Doubao
  voice on the deployed server. Detection is still simulated.

### Fixed

- **ADAS alert spoken twice on iOS/Android** — the warning was read by both the
  `hazard.alert` handler and the alert transcript's `useBrowserSpeech`. The transcript
  is now display-only (`useBrowserSpeech: false`) and the `hazard.alert` handler is the
  single speaker on all three clients (the web handler now speaks too).
- **iOS & Android playback harshness** — the agent voice was boosted 2× and then
  hard-clipped, making the real Doubao voice sound harsher than on the web. Added a
  per-sample soft limiter (linear below ≈-3 dBFS, smooth compression above) to both
  `PcmPlayer`s, the PCM-domain equivalent of the web's DynamicsCompressor — so all
  three clients now match. (Note:
  a robotic voice on Android usually means the app is on the **mock** relay, which
  has no real audio and falls back to device TTS — point it at the Doubao relay for
  the real voice.)
- **Doubao transcript duplication / garbled spacing** — the agent reply was
  accumulated from _both_ Doubao channels into one buffer: `ChatResponse` (raw LLM
  tokens, missing spaces — "I'mMax") and `TtsSentence` (the spoken text, properly
  spaced — "I'm Max"). The substring de-dup missed because the two differed, so
  depending on timing the transcript showed the reply twice in one entry, or as two
  entries — while the voice played once. Now the channels are kept in separate
  buffers, the transcript uses the spoken (TTS) text (matching the voice), and the
  reply flushes exactly once at end-of-speech. (`server/providers/doubao.ts`)

### Changed

- **iOS & Android: max-width centered HUD** — the single-column HUD was stretching
  edge-to-edge on wide tablet / iPad screens (controls hugging the top-left, the ring
  floating in empty space). It is now capped at ~560 dp and centered, so it reads as
  a phone-width column on large screens — matching the web's centered shell. Phones
  are narrower than the cap, so they are unaffected.
- **iOS & Android: tap the Max ring to start/stop** — the big turn-state ring (the
  element riders instinctively press) is now a button that toggles hands-free, in
  addition to the existing 开启免提 / 结束免提 button.
- **Agent identity** — Max never attributes itself to the underlying model
  vendor, in both Chinese and English. Enforced by a new always-appended
  `buildIdentityPrompt()` in `server/providers/doubao.ts`.

### Added

- **ADAS proactive hazard alerts (test framework)** — the mock provider now
  simulates a sensor suite that interrupts the conversation to warn of danger by
  direction: rear approach, forward collision, left/right blind spot, cross-traffic,
  pedestrian, lane departure, tailgating. New `hazard.alert` protocol event
  (`shared/agent.ts`), catalog in `shared/adas.ts`, auto-injected by
  `server/providers/mock.ts`. **Web, iOS, and Android** all react: cut in-progress
  speech, speak the warning, and show a pulsing directional banner. A selectable
  `ADAS` demo scenario showcases the alerts on a fast cadence. Covered by
  `tests/adas.test.ts`.
- **Wake word ("Max")** — on the live Doubao path the agent now only replies when
  the rider addresses it by name. Because Doubao runs ASR internally, the relay
  can't pre-filter raw audio, so `server/providers/doubao.ts` watches the rider
  transcript and suppresses Doubao's reply (drops the agent voice frames +
  transcript + TTS fallback) when the name is absent. Saying "Max" anywhere in the
  utterance addresses it (an optional greeting is allowed but not required, since
  ASR often drops it); a 12 s follow-up window keeps the conversation open without
  repeating the name. Matcher + tests in `shared/wake.ts` / `tests/wake.test.ts`.
  Toggle with `AGENT_WAKE_WORD=off`. The mock provider always responds.

### Fixed

- **iOS built-in-speaker echo** — the app heard and replied to itself on the phone
  speaker (fine on AirPods). Root cause: mic capture and playback used two separate
  `AVAudioEngine` instances, so iOS's voice-processing unit had no echo reference.
  Capture and playback now share one engine with `setVoiceProcessingEnabled(true)`,
  mirroring the web's single `AudioContext` + `echoCancellation`.
  (`ios/MaxHelmet/Agent/{AgentSession,MicStreamer,PcmPlayer}.swift`)
- **Web mic anti-aliasing** — `public/pcm-worklet.js` replaced nearest-neighbor
  decimation with a box-average filter, so mic energy above 8 kHz no longer aliases
  into the 16 kHz band and blurs ASR.
- **Web audio/render hardening** (`src/main.tsx`) — create/resume the playback
  `AudioContext` inside the start gesture (Safari autoplay), warm `speechSynthesis`
  voices on mount, and skip redundant visor-level re-renders.

### Changed

- **Android** — renamed the misnamed `jiaAudioRouter` class to `AudioRouter`.
  Documented that Android already does AEC (`VOICE_COMMUNICATION` +
  `AcousticEchoCanceler`) and the known built-in-speaker weakness (deferred,
  pending a physical-device test).

### Deployed

- AWS Lightsail test server (`wss://3.35.135.136/agent`) updated with the server-side
  changes; `Wake word ("Max"): on` confirmed live.

### Notes / follow-ups

- iOS echo fix and the Android AEC weakness can only be confirmed on a **physical
  device** (simulators/emulators don't model speaker→mic feedback).
- Bare "Max" can false-trigger on phrases like "max out" / "max speed"; revisit if
  it proves annoying in real riding.
- The Doubao wake-word gating has no automated coverage yet (no mock-upstream test
  harness); the matcher itself is unit-tested.
