import http from "node:http";

// Closing an actual origin works in WebKit, where emulated offline mode
// prevents the navigation from reaching the service worker.
export async function offlineOrigin() {
  const proxy = http.createServer((request, response) => {
    const upstream = http.request(`http://127.0.0.1:4310${request.url}`,
      { method: request.method, headers: request.headers }, (incoming) => {
        response.writeHead(incoming.statusCode ?? 502, incoming.headers);
        incoming.pipe(response);
      });
    upstream.on("error", () => response.destroy());
    request.pipe(upstream);
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
  return {
    origin,
    async close() {
      if (!proxy.listening) return;
      proxy.closeAllConnections();
      await new Promise<void>(resolve => proxy.close(() => resolve()));
    }
  };
}
