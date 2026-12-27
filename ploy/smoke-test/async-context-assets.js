// Stands in for an asset binding: one large cache file, everything else is missing. It is the tail
// worker as well, because a worker with a tail sends its bodies through the counting stream.
const CACHE = JSON.stringify({
  rows: Array.from({ length: 3_000 }, (_, i) => ({
    i,
    text: 'cached content '.repeat(5),
  })),
});

export default {
  fetch(request) {
    const { pathname } = new URL(request.url);
    if (pathname === '/gc') gc();
    if (pathname === '/page.cache') return new Response(CACHE);
    return new Response('not found', { status: 404 });
  },
  tail() {},
};
