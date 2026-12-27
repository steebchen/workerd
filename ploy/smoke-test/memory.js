const TENANT = `
const heapMib = () => new Array(131072).fill(1.5);
const retained = [];
let requests = 0;
let growing = false;
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const body = await request.text();
    if (url.pathname === "/slow") {
      retained.push(body, env.SECRET);
      for (;;) {
        for (let i = 0; i < 4; i++) retained.push(heapMib());
        await scheduler.wait(1);
      }
    }
    if (url.pathname === "/at-once") {
      retained.push(body, env.SECRET);
      try {
        for (;;) retained.push(heapMib());
      } catch (error) {
        throw new Error("not reached " + env.SECRET);
      }
    }
    if (url.pathname === "/hold") {
      for (let i = 0; i < 160; i++) retained.push(heapMib());
      return new Response("holding");
    }
    if (url.pathname === "/start-growing") growing = true;
    if (url.pathname === "/stream") {
      return new Response(new ReadableStream({
        async pull(controller) {
          await scheduler.wait(20);
          if (growing) for (let i = 0; i < 4; i++) retained.push(heapMib());
          controller.enqueue(new TextEncoder().encode("."));
        },
      }));
    }
    return new Response("requests=" + ++requests);
  }
};`;
const LARGE_TENANT = TENANT + "for (let i = 0; i < 160; i++) retained.push(heapMib());";
const loads = new Map();

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/outcomes") return env.tail.fetch("http://tail/");
    const name = url.searchParams.get("name");
    if (url.pathname === "/loads") return new Response(String(loads.get(name) ?? 0));
    const loader = name.startsWith("no-budget-") ? env.noBudgetLoader : env.loader;
    const worker = loader.get(name, () => {
      loads.set(name, (loads.get(name) ?? 0) + 1);
      return {
        compatibilityDate: "2025-09-15",
        mainModule: "tenant.js",
        modules: { "tenant.js": name.startsWith("large-") ? LARGE_TENANT : TENANT },
        globalOutbound: null,
        env: { SECRET: "secret-in-variable" },
        tails: [env.tail],
      };
    });
    const headers = new Headers(request.headers);
    headers.set("x-name", name);
    try {
      return await worker.getEntrypoint().fetch(
        new Request("http://tenant" + url.pathname, { method: request.method, headers, body: request.body }),
      );
    } catch (error) {
      return new Response("tenant failed: " + error.message, { status: 503 });
    }
  },
};
