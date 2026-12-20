// Runs the Lambda handler on your machine (in-memory store). `node local-server.mjs`
import http from 'node:http';
import { handler } from './src/handler.mjs';

const port = Number(process.env.PORT ?? 3210);
http.createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const url = new URL(req.url, 'http://localhost');
  const r = await handler({
    rawPath: url.pathname,
    requestContext: { http: { method: req.method } },
    body: chunks.length ? Buffer.concat(chunks).toString('utf8') : undefined,
  });
  res.writeHead(r.statusCode, r.headers);
  res.end(r.body);
}).listen(port, '127.0.0.1', () => console.log(`Blanket Run running at http://localhost:${port}`));
