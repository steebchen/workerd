import { DurableObject } from "cloudflare:workers";
import tenantCode from "tenant.txt";
import { work } from "work.js";

export class Actor extends DurableObject {
  fetch(request) {
    return work(new URL(request.url), this.env, this.ctx);
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const where = url.searchParams.get("in");
    const tenant = () =>
      env.loader.get(where, () => ({
        compatibilityDate: "2025-09-15",
        mainModule: "tenant.js",
        modules: { "tenant.js": tenantCode },
        env: { sink: env.sink },
      }));

    if (where === "main") return work(url, env, ctx);
    if (where === "actor") return env.actor.get(env.actor.idFromName("a")).fetch(request);
    if (where === "tenant") return tenant().getEntrypoint().fetch(request);
    if (where === "dropped") {
      const response = await tenant().getEntrypoint().fetch(request);
      const body = await response.text();
      if (!env.loader.drop(where)) throw new Error("the tenant was not cached");
      return new Response(body);
    }
    // The tenant is only loaded, and its own work only starts, inside this Worker's waitUntil().
    if (where === "chain") {
      ctx.waitUntil(
        new Promise((resolve) => setTimeout(resolve, 200))
          .then(() => tenant().getEntrypoint().fetch(request))
          .then((response) => response.text()),
      );
      return new Response("ok");
    }
    return new Response("unknown", { status: 404 });
  },
};
