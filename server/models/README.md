# Models the relay runs itself

## `silero-vad-v6.2-16k.f32`

The weights of [Silero VAD](https://github.com/snakers4/silero-vad) v6.2, the speech detector behind the turn-taking of
the `pipeline` and `local` backends and the app demo. `server/silero-vad.ts` runs them in plain TypeScript, so the relay
needs no native library for it.

|         |                                                                                                     |
| ------- | --------------------------------------------------------------------------------------------------- |
| Source  | `src/silero_vad/data/silero_vad_16k_op15.onnx` at commit `bfdc0193023f121ea5b3cc7b176dbed570a68a59` |
| SHA-256 | source `1a153a22f4509e292a94e67d6f9b85e8deb25b4988682b7e174c65279d8788e3`                           |
|         | this file `2ff111bbd149549f539bdc239b24c3c124353bdd814a8486ec5025574466970f`                        |
| Format  | 243,585 little-endian 32-bit floats and nothing else, in the order below                            |

The tensors, as they are named in the source and unchanged, one after the other: `encoder.0` to `encoder.3` (weight then
bias of each), the LSTM's `weight_ih`, `weight_hh`, `bias_ih` and `bias_hh`, and the last layer's weight and bias. The
short-time Fourier transform in front of them is computed, not stored.

Its licence:

```text
MIT License

Copyright (c) 2020-present Silero Team

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
