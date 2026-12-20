const port = process.env.PORT ?? 3000;
const url = `http://localhost:${port}/health`;

try {
  const res = await fetch(url);
  const body = await res.json();
  console.log(JSON.stringify(body));
  if (!res.ok || body.status !== 'ok') process.exit(1);
} catch (err) {
  console.error(`Health check failed for ${url}: ${err.message}`);
  process.exit(1);
}
