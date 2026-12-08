import { describeInterleavings } from "./support/typed-spoken-interleavings";

// Typed and spoken turns interleaved, on Gemini Live with the relay's turn detector and with its own
// detection: the generator, its model of each upstream and its invariants are in
// ./support/typed-spoken-interleavings.ts.
describeInterleavings(["gemini-relay", "gemini-own"]);
