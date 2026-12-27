// GET / returns one "<tenant> <outcome>" line per tenant event.
const events = [];

export default {
  tail(batch) {
    for (const event of batch) {
      events.push(
        `${event.event?.request?.headers?.['x-name']} ${event.outcome}`
      );
    }
  },
  fetch() {
    return new Response(events.map((line) => line + '\n').join(''));
  },
};
