// Keeps every project in Stefan's Supabase account from staying paused: restores paused ones and
// sends each active one a real Data API request. Run daily by .github/workflows/supabase-keeper.yml.
//   SUPABASE_ACCESS_TOKEN=sbp_... node keeper.mjs
// Prints a Markdown report and exits 1 if any project could not be kept, so the run fails.
import { pathToFileURL } from "node:url";

const STUCK = new Set(["INIT_FAILED", "RESTORE_FAILED", "PAUSE_FAILED"]);

export async function keep({
  token,
  api = "https://api.supabase.com",
  projectUrl = (ref) => `https://${ref}.supabase.co`,
  waitMs = 15 * 60 * 1000,
  pollMs = 15 * 1000,
}) {
  const call = async (method, path) => {
    const response = await fetch(`${api}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}` },
    });
    const body = await response.json().catch(() => ({}));
    return { ok: response.ok, status: response.status, body };
  };

  const listed = await call("GET", "/v1/projects");
  if (!listed.ok) {
    throw new Error(
      `Supabase refused to list the projects (${listed.status}: ${listed.body.message ?? "no message"}). ` +
        "If the token expired or was revoked, make a new one at https://supabase.com/dashboard/account/tokens " +
        "and run: gh secret set SUPABASE_ACCESS_TOKEN -R stefan1575/supabase-keeper",
    );
  }
  const projects = listed.body.filter((project) => project.status !== "REMOVED");

  const keepOne = async ({ ref, name, status: listed }) => {
    const deadline = Date.now() + waitMs;
    // Waits out a project that is coming up, going down or restoring.
    const settle = async (status, settled) => {
      while (!settled.includes(status) && !STUCK.has(status)) {
        if (Date.now() > deadline) {
          throw new Error(`it was still ${status} after ${waitMs / 60000} minutes`);
        }
        await sleep(pollMs);
        const read = await call("GET", `/v1/projects/${ref}`);
        if (!read.ok) throw new Error(`its status could not be read (${read.status}: ${read.body.message})`);
        status = read.body.status;
      }
      if (STUCK.has(status)) throw new Error(`Supabase reports it as ${status}`);
      return status;
    };
    const done = [];
    try {
      if ((await settle(listed, ["ACTIVE_HEALTHY", "INACTIVE"])) === "INACTIVE") {
        const restore = await call("POST", `/v1/projects/${ref}/restore`);
        if (!restore.ok) {
          throw new Error(
            `Supabase refused to restore it (${restore.status}: ${restore.body.message ?? "no message"})`,
          );
        }
        done.push("was paused, restore accepted");
        await settle("RESTORING", ["ACTIVE_HEALTHY"]);
        done.push("back up");
      }
      const keys = await call("GET", `/v1/projects/${ref}/api-keys`);
      const key =
        keys.ok &&
        (keys.body.find((k) => k.type === "publishable") ?? keys.body.find((k) => k.name === "anon"));
      if (!key) throw new Error(`its API keys could not be read (${keys.status})`);
      // A GraphQL request goes through the project's Data API to Postgres, as an app's would.
      // A project that was just coming up can take a little longer than its status to answer.
      for (;;) {
        const answer = await ping(projectUrl(ref), key.api_key);
        if (answer === "Query") break;
        if (listed === "ACTIVE_HEALTHY" || Date.now() > deadline) {
          throw new Error(`its Data API did not answer a request (${answer})`);
        }
        await sleep(pollMs);
      }
      done.push("kept active");
      return { ref, name, done, problem: null };
    } catch (error) {
      return { ref, name, done, problem: error.message };
    }
  };

  return Promise.all(projects.map(keepOne));
}

async function ping(url, apikey) {
  try {
    const response = await fetch(`${url}/graphql/v1`, {
      method: "POST",
      headers: { apikey, "Content-Type": "application/json" },
      body: JSON.stringify({ query: "{ __typename }" }),
    });
    const text = await response.text();
    const typename = response.ok ? JSON.parse(text).data?.__typename : undefined;
    return typename ?? `${response.status}: ${text.slice(0, 200)}`;
  } catch (error) {
    return error.message;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function report(results) {
  const lines = results.map(({ ref, name, done, problem }) => {
    const steps = [...done, ...(problem ? [`NOT KEPT: ${problem}`] : [])].join(", ");
    return `- ${name} (${ref}): ${steps}`;
  });
  const failed = results.filter((result) => result.problem).length;
  const head =
    `Supabase keeper: ${results.length} project${results.length === 1 ? "" : "s"} found` +
    (failed ? `, ${failed} not kept. https://supabase.com/dashboard/projects` : ", all kept.");
  return [head, ...lines].join("\n");
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const token = process.env.SUPABASE_ACCESS_TOKEN;
  if (!token) {
    console.log("SUPABASE_ACCESS_TOKEN is not set.");
    process.exit(1);
  }
  try {
    const results = await keep({ token });
    console.log(report(results));
    process.exitCode = results.some((result) => result.problem) ? 1 : 0;
  } catch (error) {
    console.log(`Supabase keeper: ${error.message}`);
    process.exitCode = 1;
  }
}
