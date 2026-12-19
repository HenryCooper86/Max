# Chat

Chat is the same assistant in writing, for when talking is inconvenient. It is in the web app and in the iPhone and
Android apps, and it looks and works the same in all three. The homepage shows it at
[max.bionicloud.net/#chat](https://max.bionicloud.net/#chat).

<p align="center">
  <a href="https://max.bionicloud.net/video/phone-ios-en.mp4"><img src="../public/video/phone-ios-en.jpg" width="250" alt="Chat in the iPhone app: a spoken question and the answer, each with its time, and the copy button under the reply." /></a>
  <a href="https://max.bionicloud.net/video/phone-android-en.mp4"><img src="../public/video/phone-android-en.jpg" width="250" alt="Chat in the Android app, showing the same conversation." /></a>
  <br /><sub>Chat in the iPhone and Android apps during the guided demo ride. Each picture opens its recording.</sub>
</p>

With hands-free off, a message typed in Chat opens a silent [text chat](protocol.md#text-chats) with the relay: no
microphone, no sound, written replies. A chat model answers, so it works whatever the voice backend is, and it uses no
voice minutes. Tools, memory and guardrails work as they do in a voice conversation.

## What it does

| In Chat                   | What happens                                                                                                                                                            |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Messages                  | Your words on the right, the assistant's on the left, with the name and the time under each. A line names the day ("Yesterday", "Dec 17") where the history crosses one |
| An empty chat             | Offers a few questions to begin with, one tap each                                                                                                                      |
| Stopping an answer        | While the assistant answers, the send button is a stop button: it writes no more, what it had written stays, and the next message can go out at once                    |
| Hearing a reply           | The speaker under a reply reads it aloud in the voice the assistant talks with in hands-free, made by the relay. The phone's or browser's own voice is never used       |
| Copying a reply           | The copy button under a reply puts the whole reply on the clipboard                                                                                                     |
| A long conversation       | A round arrow brings you back to the newest message once you have scrolled up. The website lists the newest 60 messages and has "Show earlier messages"                 |
| A message that did not go | Stays where it is, marked as not sent; a tap sends it again                                                                                                             |
| What you were typing      | Is still there after you close Chat and open it again. A count appears as a message nears the 2000-character limit                                                      |
| History                   | Kept on the device. "Clear chat" removes it, and the conversation the assistant would answer from                                                                       |
| While hands-free is on    | Chat shows the conversation as it is spoken. To type, end hands-free; the phone apps also take typed turns during hands-free where the voice backend accepts them       |

## One language

The assistant answers only in the language chosen in Settings, whatever language is typed or spoken: English chosen,
English only; Chinese chosen, Chinese only. The same rule holds in a voice conversation.

Until a language is chosen the apps follow the system: the website starts in the browser's language and the phone apps
in the phone's, Chinese for a Chinese system and English for any other. Changing the language starts the chat's
connection again in the new one.

## When the server cannot be reached

A phone's network comes and goes. The iOS and Android apps tell a relay that could not be asked from one that has no
text chat:

- The field says "Can't reach the server. Trying again…", and the app asks `/health` again after 2, 5, 10 and 20
  seconds, then every 30, until it answers. Chat turns back on by itself.
- What the relay offered the last time it answered is remembered for that address, so Chat and the speaker are there at
  once the next time the app opens, even with no network.
- "This relay has no text chat" is shown only for a relay that answered and said so.

## What the relay needs

- A chat model. `GET /health` says `"textChat": true` when the relay has one; see `TEXT_LLM_*` and `TEXT_CHAT` in
  [configuration](configuration.md). Unset, the model follows the voice backend in use.
- For the speaker button, a relay that can make the assistant's voice: `/health` says `"readAloud": true`. Where it
  cannot, the app says so.
- For the stop button, a relay that takes [`reply.stop`](protocol.md#replystop) (`capabilities.replyStop`). Against an
  older relay the button is not shown.

Phone calls, the public demo and Max Cloud projects do not have text chats. The limits (turns a minute, characters a
message) and the events themselves are in [the protocol](protocol.md#text-chats); what each phone app does is in
[mobile parity](mobile-parity.md).
