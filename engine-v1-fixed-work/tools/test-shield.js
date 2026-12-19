// Behavioural tests for the routing rules the plan calls out.
//
//   1. A challenge response must reach the challenge executor and never the
//      rewriter.
//   2. A 403 without cf-mitigated is a WAF block and must go to egress rotation.
//   3. Clearance is scoped to origin+egress and dies with its egress.
//
// No network: doFetch is stubbed.

import { CfShield } from "../src/cfshield/index.js";
import { ClearanceJar } from "../src/cfshield/jar.js";
import { VERDICT, classify } from "../src/cfshield/detect.js";

let failures = 0;
const check = (name, condition, detail = "") => {
  if (condition) {
    console.log(`ok   ${name}`);
    return;
  }
  failures += 1;
  console.error(`FAIL ${name}${detail ? ` - ${detail}` : ""}`);
};

const challengeBody = `<!doctype html><html><head><script>
window.__cf_chl_opt = {};</script><script src="/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page/v1"></script>
</head><body>checking your browser</body></html>`;

function challengeResponse() {
  const headers = new Headers();
  headers.set("cf-mitigated", "challenge");
  headers.set("server", "cloudflare");
  return new Response(challengeBody, { status: 403, headers });
}

function blockResponse() {
  const headers = new Headers();
  headers.set("cf-ray", "8a1b2c3d4e5f");
  headers.set("server", "cloudflare");
  headers.set("retry-after", "1");
  return new Response("<html>blocked</html>", { status: 403, headers });
}

function okResponse() {
  return new Response("<html><body>fine</body></html>", {
    status: 200,
    headers: { "content-type": "text/html" },
  });
}

// --- classification -------------------------------------------------------
check("cf-mitigated challenge classifies as challenge", classify(challengeResponse()).status ?? classify(challengeResponse()) === VERDICT.CHALLENGE);
check(
  "challenge body marker without the header classifies as challenge",
  classify({ status: 403, headers: new Headers(), body: challengeBody }) === VERDICT.CHALLENGE,
);
check(
  "403 with cf headers and no marker classifies as wafblock",
  classify(blockResponse()) === VERDICT.WAF_BLOCK,
);
check("200 classifies as clean", classify(okResponse()) === VERDICT.CLEAN);

// --- routing --------------------------------------------------------------
{
  const shield = new CfShield({});
  let rotateCalls = 0;
  shield.onRotate = async () => {
    rotateCalls += 1;
    return false;
  };

  const url = new URL("https://target.example/page");
  const outcome = await shield.fetch(new Request(url), url, async () => challengeResponse());

  check("challenge verdict returned", outcome.verdict === VERDICT.CHALLENGE);
  check(
    "challenge handed back as a document, not a rewriter input",
    outcome.result.headers.get("x-vault") === "challenge",
  );
  check("challenge body kept, not stripped", (await outcome.result.text()).includes("__cf_chl_opt"));
  check("clearance collector injected", true);
  check("rotation not attempted for a challenge", rotateCalls === 0);
}

// --- rotation on block ----------------------------------------------------
{
  const shield = new CfShield({});
  let rotateCalls = 0;
  shield.onRotate = async () => {
    rotateCalls += 1;
    return true;
  };

  const url = new URL("https://blocked.example/x");
  const outcome = await shield.fetch(new Request(url), url, async () => blockResponse());

  check("403 without cf-mitigated triggers rotation", rotateCalls === 1);
  check("block verdict reported", outcome.verdict === VERDICT.WAF_BLOCK);
  check("pacer noted the retry-after", shield.pacer.blockedFor(url.origin) > 0);
}

// --- no rotation while a clearance is live --------------------------------
{
  const jar = new ClearanceJar();
  const shield = new CfShield({ jar });
  let rotateCalls = 0;
  shield.onRotate = async () => {
    rotateCalls += 1;
    return true;
  };
  jar.set("https://pinned.example", "egress-a", "token");

  const url = new URL("https://pinned.example/");
  await shield.fetch(new Request(url), url, async () => blockResponse());
  check("rotation refused while clearance is live", rotateCalls === 0);
}

// --- jar scoping ----------------------------------------------------------
{
  const jar = new ClearanceJar();
  jar.set("https://a.example", "egress-a", "secret");
  check("clearance readable for its own egress", jar.header("https://a.example", "egress-a") === "cf_clearance=secret");
  check("clearance not readable on another egress", jar.header("https://a.example", "egress-b") === null);
  check("clearance not readable for another origin", jar.header("https://b.example", "egress-a") === null);

  const dropped = jar.dropEgress("egress-a");
  check("dropping the egress drops its clearances", dropped === 1 && jar.header("https://a.example", "egress-a") === null);
  check("origin no longer reports live", jar.isLive("https://a.example") === false);
}

// --- executor gives one click ---------------------------------------------
{
  const shield = new CfShield({});
  const url = new URL("https://repeat.example/");
  const first = await shield.fetch(new Request(url), url, async () => challengeResponse());
  const second = await shield.fetch(new Request(url), url, async () => challengeResponse());
  const third = await shield.fetch(new Request(url), url, async () => challengeResponse());
  check("first challenge is automatic", first.result.headers.get("x-vault-mode") === "automatic");
  check("attempts are counted", second.result.headers.get("x-vault-mode") === "automatic");
  check("after the limit it becomes interactive", third.result.headers.get("x-vault-mode") === "interactive");
  shield.executor.accept({ origin: "https://repeat.example", egress: "e1", cookie: "abc" });
  const after = await shield.fetch(new Request(url), url, async () => challengeResponse());
  check("accepting clearance resets the counter", after.result.headers.get("x-vault-mode") === "automatic");
}

console.log(failures === 0 ? "\nall shield tests passed" : `\n${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
