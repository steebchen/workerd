const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Answers right away (or after `hold` ms, or with a stream that lasts `stream` ms) and leaves the
// work named by the path to waitUntil(). Runs in the main Worker, in a tenant and in an actor.
export async function work(url, env, ctx) {
  const params = url.searchParams;
  const ms = Number(params.get('ms') ?? 300);
  const report = (step) =>
    env.sink.fetch(`http://sink/${params.get('id')}/${step}`);
  const later = (step) => sleep(ms).then(() => report(step));
  const kinds = {
    '/none': () => {},
    '/task': () => ctx.waitUntil(later('done')),
    // Each step is only registered once the one before it is done.
    '/nested': () =>
      ctx.waitUntil(
        later('first').then(() =>
          ctx.waitUntil(
            later('second').then(() => ctx.waitUntil(later('done')))
          )
        )
      ),
    // The runner never answers this.
    '/stuck': () => ctx.waitUntil(report('hang')),
    // Nothing can settle this any more, so workerd itself gives up on it.
    '/never': () => ctx.waitUntil(new Promise(() => {})),
    '/spin': () =>
      ctx.waitUntil(
        sleep(ms).then(() => {
          for (;;) {}
        })
      ),
    // Written to stderr.
    '/log': () => ctx.waitUntil(sleep(ms).then(() => console.error('log'))),
    '/reject': () => {
      ctx.waitUntil(
        sleep(50).then(() => Promise.reject(new Error('rejected on purpose')))
      );
      ctx.waitUntil(later('done'));
    },
  };
  // Tells the runner that the request is open and its time starts.
  if (params.has('hold') || params.has('stream')) await report('open');
  if (params.has('hold')) await sleep(Number(params.get('hold')));
  kinds[url.pathname]();
  if (!params.has('stream')) return new Response('ok');

  const end = Date.now() + Number(params.get('stream'));
  const chunk = new TextEncoder().encode('.');
  return new Response(
    new ReadableStream({
      async pull(controller) {
        controller.enqueue(chunk);
        if (Date.now() >= end) return controller.close();
        await sleep(50);
      },
    })
  );
}

export default {
  fetch: (request, env, ctx) => work(new URL(request.url), env, ctx),
};
