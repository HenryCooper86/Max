import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { learnAboutUser, type LearningTurn } from "../server/profile-learning";
import { flushUserMemory, resetUserMemoryForTests, upsertProfileItem, userProfile } from "../server/user-memory";

const user = "11111111-1111-4111-8111-111111111111";
const model = { baseUrl: "http://llm.local/v1/", apiKey: "k", model: "small" };
const answer = (content: unknown, status = 200) =>
  new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(content) } }] }), { status });

const turns: LearningTurn[] = [
  { at: 100, speaker: "rider", text: "我在浦东的一家咖啡店上班，我平时喜欢听爵士乐。" },
  { at: 200, speaker: "agent", text: "好的。你住在静安区，对吗？" },
  { at: 300, speaker: "rider", text: "My friend lives in Pudong and I like green tea." },
  { at: 400, speaker: "rider", text: "My dog is called Rex." }
];

describe("learning about a user from a conversation", () => {
  let directory: string;
  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "profile-learning-"));
    vi.stubEnv("USER_MEMORY_FILE", path.join(directory, "memory.json"));
  });
  afterEach(async () => {
    await flushUserMemory();
    resetUserMemoryForTests();
    vi.unstubAllEnvs();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const learn = (reply: unknown, input = turns) => {
    const request = vi.fn(async () => answer(reply));
    return { request, done: learnAboutUser(user, input, model, { request: request as never }) };
  };

  it("asks once, with the turns and the profile, and keeps items quoted from the user", async () => {
    upsertProfileItem(user, { kind: "name", value: "Sam", source: "said" }, 50);
    const { request, done } = learn({
      items: [
        { kind: "preference", label: "music", value: "爵士乐", quote: "我平时喜欢听爵士乐" },
        { kind: "person", label: "dog", value: "Rex", quote: "My dog is called Rex" },
        { kind: "preference", label: "drink", value: "green tea", quote: "I like green tea" }
      ],
      forget: []
    });
    expect(await done).toBe(3);
    expect(request).toHaveBeenCalledTimes(1);
    const [url, init] = request.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://llm.local/v1/chat/completions");
    const body = JSON.parse(init.body as string);
    expect(body).toMatchObject({ model: "small", temperature: 0, response_format: { type: "json_object" } });
    expect(JSON.parse(body.messages[1].content)).toMatchObject({
      profile: [{ kind: "name", value: "Sam" }],
      turns: [{ role: "user" }, { role: "assistant" }, { role: "user" }, { role: "user" }]
    });
    const items = userProfile(user);
    expect(items.find((item) => item.label === "music")).toMatchObject({
      source: "learned",
      said: "我平时喜欢听爵士乐",
      at: 100
    });
    expect(items.find((item) => item.label === "dog")).toMatchObject({ value: "Rex", at: 400 });
  });

  it("drops an item whose quote the user never said", async () => {
    const { done } = learn({
      items: [{ kind: "place", label: "home", value: "Chaoyang", quote: "I live in Chaoyang" }]
    });
    expect(await done).toBe(0);
    expect(userProfile(user).filter((item) => item.kind === "place")).toEqual([]);
  });

  it("drops an item about somebody else", async () => {
    const { done } = learn({
      items: [{ kind: "place", label: "home", value: "Pudong", quote: "My friend lives in Pudong" }]
    });
    expect(await done).toBe(0);
    expect(userProfile(user)).toEqual([]);
  });

  it("drops an item that is only in the assistant's turn", async () => {
    const { done } = learn({
      items: [{ kind: "place", label: "home", value: "静安区", quote: "你住在静安区" }]
    });
    expect(await done).toBe(0);
    expect(userProfile(user)).toEqual([]);
  });

  it("drops a value that is not in its quote, and an item with no label", async () => {
    const { done } = learn({
      items: [
        { kind: "preference", label: "music", value: "rock", quote: "我平时喜欢听爵士乐" },
        { kind: "place", value: "浦东", quote: "我在浦东的一家咖啡店上班" }
      ]
    });
    expect(await done).toBe(0);
  });

  it("does not replace something the user said later, in so many words", async () => {
    upsertProfileItem(user, { kind: "place", label: "work", value: "Lujiazui", source: "said", at: 500 }, 500);
    const { done } = learn({
      items: [{ kind: "place", label: "work", value: "浦东", quote: "我在浦东的一家咖啡店上班" }]
    });
    expect(await done).toBe(0);
    expect(userProfile(user)[0]).toMatchObject({ value: "Lujiazui", source: "said" });
  });

  it("forgets only what was learned", async () => {
    upsertProfileItem(user, { kind: "preference", label: "music", value: "blues", source: "learned" }, 10);
    upsertProfileItem(user, { kind: "place", label: "home", value: "Main St", source: "said" }, 10);
    const { done } = learn({
      items: [],
      forget: [
        { kind: "preference", label: "music" },
        { kind: "place", label: "home" }
      ]
    });
    await done;
    expect(userProfile(user).map((item) => item.label)).toEqual(["home"]);
  });

  it("asks nothing when the user said nothing, and ignores a failing model", async () => {
    const request = vi.fn();
    expect(
      await learnAboutUser(user, [{ at: 1, speaker: "agent", text: "Hello" }], model, { request: request as never })
    ).toBe(0);
    expect(request).not.toHaveBeenCalled();
    for (const failing of [
      async () => new Response("", { status: 503 }),
      async () => answer("not an object"),
      async () => {
        throw new Error("ECONNREFUSED");
      }
    ]) {
      expect(await learnAboutUser(user, turns, model, { request: failing as never })).toBe(0);
    }
    expect(userProfile(user)).toEqual([]);
  });

  it("does nothing when memory is off", async () => {
    vi.stubEnv("USER_MEMORY_FILE", "off");
    const request = vi.fn();
    expect(await learnAboutUser(user, turns, model, { request: request as never })).toBe(0);
    expect(request).not.toHaveBeenCalled();
  });
});
