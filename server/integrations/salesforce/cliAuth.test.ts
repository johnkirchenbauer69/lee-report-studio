import { expect, it } from "vitest";
import { cliAuth } from "./cliAuth.ts";

const account = "report@example.com";
const session = { username: account, connectedStatus: "Connected",
  instanceUrl: "https://example.my.salesforce.com", accessToken: "test-session" };

it("uses the requested Salesforce CLI account and refreshes the session on demand", async () => {
  let calls = 0;
  const auth = cliAuth(account, async username => {
    expect(username).toBe(account);
    return JSON.stringify({ result: { ...session, accessToken: "session-" + ++calls } });
  });
  expect((await auth.authenticate()).accessToken).toBe("session-1");
  expect((await auth.authenticate()).accessToken).toBe("session-2");
});

it.each([{ username: "other@example.com" }, { connectedStatus: "Expired" },
  { instanceUrl: "https://example.invalid" }, { accessToken: "" }])("rejects invalid CLI sessions", async overrides => {
  const auth = cliAuth(account, async () => JSON.stringify({ result: { ...session, ...overrides } }));
  await expect(auth.authenticate()).rejects.toThrow("Salesforce CLI sign-in unavailable");
});

it("does not include CLI output in errors", async () => {
  const auth = cliAuth(account, async () => { throw new Error(JSON.stringify(session)); });
  await expect(auth.authenticate()).rejects.not.toThrow("test-session");
});
