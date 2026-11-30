export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const esEnllacTransfer = /^\/[0-9a-f]{16}(\/arxiu\/.+)?$/i.test(url.pathname);

    if (esEnllacTransfer) {
      const desti = `https://api.transfer.tonicamacho.pro${url.pathname}${url.search}`;
      return fetch(new Request(desti, request));
    }

    if (env && env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    return fetch(request);
  },
};
