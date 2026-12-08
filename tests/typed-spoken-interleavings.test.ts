import { describeInterleavings } from "./support/typed-spoken-interleavings";

// Typed and spoken turns interleaved, on the OpenAI-dialect engine and a scripted one: the generator,
// its model of each upstream and its invariants are in ./support/typed-spoken-interleavings.ts.
describeInterleavings(["openai", "scripted"]);
