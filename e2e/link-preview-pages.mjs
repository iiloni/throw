// A web page for link preview E2E tests, run inside the app container (`./scripts/dev.sh exec`)
// so the server reaches it on loopback (`LINK_PREVIEW_ALLOW_LOOPBACK`). Prints its port, then
// one JSON line per request, and exits when its stdin closes.
import { createServer } from 'node:http';

// A 120 × 80 blue PNG: the page's image and its icon.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAHgAAABQCAIAAABd+SbeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAABHklEQVR4nO3UUY0DARTDwDJaaIVsKiXQ316eTiMFgeX49byz5/cQXig/f6Ia0AHdf3obowO6uYaMbg5OOro5jQ7o5hoyujk46ejmNDqgm2vI6ObgpKOb0+iAbq4ho5uDk45uTqMDurmGjG4OTjq6OY0O6OYaMro5OOno5jQ6oJtryOjm4KSjm9PogG6uIaObg5OObk6jA7q5hoxuDk46ujmNDujmGjK6OTjp6OY0OqCba8jo5uCko5vT6IBuriGjm4OTjm5OowO6uYaMbg5OOro5jQ7o5hoyujk46ejmNDqgm2vI6ObgpKOb0+iAbq4ho5uDk45uTqMDurmGjG4OTjq6OY0O6OYaMro5OOno5jQ6oJtryOjm4KSjOdOv+wBzEdK60x0TvQAAAABJRU5ErkJggg==',
  'base64',
);

let served = 0;
const server = createServer((request, response) => {
  process.stdout.write(`${JSON.stringify({ method: request.method, url: request.url })}\n`);
  const path = new URL(request.url ?? '/', 'http://pages').pathname;
  if (path === '/article') {
    served += 1;
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(`<!doctype html><html><head>
      <title>Fallback title</title>
      <meta property="og:title" content="Field notes, take ${served}">
      <meta property="og:description" content="What a link preview shows of a page.">
      <meta property="og:site_name" content="Pages">
      <meta property="og:image" content="/card.png">
      <meta name="theme-color" content="#2f6fdf">
      <link rel="icon" href="/icon.png">
    </head><body><p>Hello</p></body></html>`);
  } else if (path === '/card.png' || path === '/icon.png') {
    response.writeHead(200, { 'content-type': 'image/png' });
    response.end(PNG);
  } else {
    response.writeHead(404).end();
  }
});

server.listen(0, '127.0.0.1', () => {
  process.stdout.write(`${JSON.stringify({ port: server.address().port })}\n`);
});

process.stdin.resume();
process.stdin.on('end', () => process.exit(0));
// Never outlive a test that lost track of it.
setTimeout(() => process.exit(0), 10 * 60_000).unref();
