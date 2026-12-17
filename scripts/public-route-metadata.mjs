import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const canonicalOrigin = 'https://trytrovan.com';
const routeName = /^\/(?:[a-z][a-z0-9-]*(?:\/[a-z][a-z0-9-]*)*)?$/;
const marketingImagePreload = /[ \t]*<link\s+rel="preload"\s+as="image"\s+href="\/marketing\/pilot-planner-preview-768\.webp"[^>]*>\r?\n?/gi;
const escapeHtml = (value) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
const assetPath = (route) => route === '/' ? 'index.html' : route.slice(1) + '.html';

function requireOne(html, pattern, replacement, label) {
  if ([...html.matchAll(pattern)].length !== 1) throw new Error(`Expected exactly one ${label} in the frontend HTML shell`);
  return html.replace(pattern, () => replacement);
}

function render(html, route, { title, description }) {
  const canonical = canonicalOrigin + route;
  const name = escapeHtml(title);
  const summary = escapeHtml(description);
  const item = (attr, key, content) => {
    const expression = new RegExp(`<meta\\s+${attr}="${key}"[^>]*>`, 'gi');
    html = requireOne(html, expression, `<meta ${attr}="${key}" content="${content}" />`, key);
  };
  html = requireOne(html, /<title>[\s\S]*?<\/title>/gi, `<title>${name}</title>`, 'title');
  html = requireOne(html, /<link\s+rel="canonical"[^>]*>/gi, `<link rel="canonical" href="${canonical}" />`, 'canonical link');
  item('name', 'description', summary);
  item('name', 'robots', route === '/login' ? 'noindex, nofollow' : 'index, follow, max-image-preview:large');
  item('property', 'og:title', name);
  item('property', 'og:description', summary);
  item('property', 'og:url', canonical);
  item('name', 'twitter:title', name);
  item('name', 'twitter:description', summary);
  // Derive each public fallback from the same escaped catalog as its metadata.
  // Login must not inherit the homepage or any sales controls.
  if (route !== '/') {
    const fallback = route === '/login'
      ? '<main id="public-fallback"><h1>Sign in to Trovan</h1><p>JavaScript is required to sign in.</p><a href="/support">Get help</a></main>'
      : `<main id="public-fallback"><p>Trovan</p><h1>${name}</h1><p>${summary}</p>
          <nav aria-label="Explore Trovan"><a href="/">Home</a> <a href="/pricing">Pricing</a>
          <a href="/security">Security</a> <a href="/support">Support</a>
          <a href="mailto:sales@trytrovan.com">Talk to us</a></nav></main>`;
    html = requireOne(html, /<main id="public-fallback">[\s\S]*?<\/main>/gi, fallback, 'public fallback');
  }
  // Keep the existing homepage hint. These secondary shells must not preload a homepage image,
  // especially the current login screen, which does not display that image.
  return route === '/' ? html : html.replace(marketingImagePreload, '');
}

export function publicRouteFileEntries(catalog) {
  if (!catalog || typeof catalog !== 'object' || !Object.hasOwn(catalog, '/') || !Object.hasOwn(catalog, '/login')) {
    throw new Error('The public metadata catalog must include the website and login routes');
  }
  const entries = Object.entries(catalog).map(([route, data]) => {
    if (!routeName.test(route) || !data || !['title', 'description'].every(key => typeof data[key] === 'string' && data[key].trim())) {
      throw new Error('Invalid route or metadata in the public catalog');
    }
    return { route, file: assetPath(route), data };
  });
  if (new Set(entries.map(entry => entry.file)).size !== entries.length) {
    throw new Error('Duplicate HTML file in the public metadata catalog');
  }
  return entries;
}

export function readPublicRouteCatalog() {
  const url = new URL('../frontend/src/pages/public-site/publicSeo.json', import.meta.url);
  return JSON.parse(readFileSync(url, 'utf8'));
}

export function publicRouteShells({ distRoot, catalog, verify = false }) {
  const html = readFileSync(resolve(distRoot, 'index.html'), 'utf8');
  const shells = publicRouteFileEntries(catalog).map(({ route, file, data }) => ({
    path: resolve(distRoot, file), route, body: render(html, route, data),
  }));
  for (const { path, route, body } of shells) {
    if (verify) {
      if (readFileSync(path, 'utf8') !== body) throw new Error(`Raw HTML does not match the current metadata or exact application bundle for ${route}`);
    } else {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, body, 'utf8');
    }
  }
  return shells.length;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (!['--write', '--verify'].includes(process.argv[2])) throw new Error('Expected --write or --verify');
    const verify = process.argv[2] === '--verify';
    const frontend = fileURLToPath(new URL('../frontend/', import.meta.url));
    const catalog = readPublicRouteCatalog();
    const count = publicRouteShells({ distRoot: resolve(frontend, 'dist'), catalog, verify });
    console.log(`${verify ? 'Verified' : 'Generated'} ${count} website and login HTML metadata shells.`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
