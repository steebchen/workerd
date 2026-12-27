const retained = [];
export default {
  fetch() {
    for (;;) retained.push(new Array(131072).fill(1.5));
  },
};
