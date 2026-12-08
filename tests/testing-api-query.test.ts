import { afterEach, describe, expect, it, vi } from "vitest";
import { testingApi } from "../src/lib/testing-api";

afterEach(() => vi.unstubAllGlobals());

function stubFetch() {
  const storage = { getItem: () => null, setItem: () => undefined, removeItem: () => undefined };
  vi.stubGlobal("window", {
    location: { search: "", hash: "", pathname: "/" },
    localStorage: storage,
    sessionStorage: storage
  });
  vi.stubGlobal("localStorage", storage);
  vi.stubGlobal("sessionStorage", storage);
  const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ ok: true, items: [], total: 0 })));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

// Browsers before Safari 17 / Chrome 113 have no URLSearchParams.size.
function withoutSize() {
  const Original = URLSearchParams;
  class NoSize extends Original {}
  Object.defineProperty(NoSize.prototype, "size", { get: () => undefined });
  vi.stubGlobal("URLSearchParams", NoSize);
}

describe("testing session query", () => {
  it("sends the filters on a browser without URLSearchParams.size", async () => {
    withoutSize();
    const fetchMock = stubFetch();
    await testingApi.fetchSessions({ quality: "fail", cursor: "c1", limit: 25 });
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe("/testing/sessions?quality=fail&cursor=c1&limit=25");
  });

  it("sends no query string when nothing is filtered", async () => {
    withoutSize();
    const fetchMock = stubFetch();
    await testingApi.fetchSessions({});
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe("/testing/sessions");
  });
});
