import express from 'express';

let server = null;
let port = null;

function createTestApp() {
  const app = express();
  app.use(express.urlencoded({ extended: true }));

  // 1x1 transparent PNG
  const samplePngBase64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Z4mQAAAAASUVORK5CYII=';
  
  // Simple pages for navigation tests
  // A page with its own JavaScript state, as a web app has. Its title
  // says whether an init script reached the page's own window before the page ran.
  app.get('/pageGlobal', (req, res) => {
    res.send(`
      <!DOCTYPE html>
      <html><head><title>Page Global</title></head>
      <body>
        <h1>Page global</h1>
        <script>
          window.appState = { user: 'ada' };
          document.title = window.__initHook === 'installed' ? 'hooked' : 'plain';
        </script>
      </body></html>
    `);
  });

  app.get('/pageA', (req, res) => {
    res.send(`
      <!DOCTYPE html>
      <html><head><title>Page A</title></head>
      <body>
        <h1>Welcome to Page A</h1>
        <p>This is the first test page.</p>
        <a href="/pageB">Go to Page B</a>
      </body></html>
    `);
  });
  
  app.get('/pageB', (req, res) => {
    res.send(`
      <!DOCTYPE html>
      <html><head><title>Page B</title></head>
      <body>
        <h1>Welcome to Page B</h1>
        <p>This is the second test page.</p>
        <a href="/pageA">Go to Page A</a>
      </body></html>
    `);
  });

  // A deterministic upstream failure for navigation error handling tests.
  app.get('/unavailable', (req, res) => {
    res.status(503).send('Temporarily unavailable');
  });

  // A response that never completes, used to exercise navigation timeouts.
  app.get('/slow-navigation', () => {
    // Deliberately leave the HTTP response open until the browser aborts it.
  });

  // Page that fires a client-side redirect shortly after DOMContentLoaded
  app.get('/lateRedirect', (req, res) => {
    res.send(`
      <!DOCTYPE html>
      <html><head><title>Late Redirect</title></head>
      <body>
        <h1>Redirecting soon</h1>
        <script>setTimeout(() => { location.href = '/pageA'; }, 300);</script>
      </body></html>
    `);
  });

  app.get('/connection-reset', (req, res) => {
    req.socket.destroy();
  });

  // Page with multiple links for links extraction test
  app.get('/links', (req, res) => {
    res.send(`
      <!DOCTYPE html>
      <html><head><title>Links Page</title></head>
      <body>
        <h1>Links Collection</h1>
        <ul>
          <li><a href="https://example.com/link1">Example Link 1</a></li>
          <li><a href="https://example.com/link2">Example Link 2</a></li>
          <li><a href="https://example.com/link3">Example Link 3</a></li>
          <li><a href="https://example.com/link4">Example Link 4</a></li>
          <li><a href="https://example.com/link5">Example Link 5</a></li>
        </ul>
      </body></html>
    `);
  });
  
  // Page for typing tests with live preview
  app.get('/typing', (req, res) => {
    res.send(`
      <!DOCTYPE html>
      <html><head><title>Typing Test</title></head>
      <body>
        <h1>Typing Test Page</h1>
        <input type="text" id="input" placeholder="Type here..." />
        <div id="preview"></div>
        <script>
          document.getElementById('input').addEventListener('input', (e) => {
            document.getElementById('preview').textContent = 'Preview: ' + e.target.value;
          });
        </script>
      </body></html>
    `);
  });
  
  // Page for Enter key test - redirects on Enter
  app.get('/enter', (req, res) => {
    res.send(`
      <!DOCTYPE html>
      <html><head><title>Enter Test</title></head>
      <body>
        <h1>Press Enter Test</h1>
        <input type="text" id="searchInput" placeholder="Type and press Enter..." />
        <script>
          document.getElementById('searchInput').addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
              const value = e.target.value;
              window.location.href = '/entered?value=' + encodeURIComponent(value);
            }
          });
        </script>
      </body></html>
    `);
  });
  
  app.get('/entered', (req, res) => {
    const value = req.query.value || '';
    res.send(`
      <!DOCTYPE html>
      <html><head><title>Entered</title></head>
      <body>
        <h1>Entry Received</h1>
        <p id="result">Entered: ${value}</p>
      </body></html>
    `);
  });
  
  // Form submission test
  app.get('/form', (req, res) => {
    res.send(`
      <!DOCTYPE html>
      <html><head><title>Form Test</title></head>
      <body>
        <h1>Form Submission Test</h1>
        <form action="/submitted" method="POST">
          <label for="username">Username:</label>
          <input type="text" id="username" name="username" />
          <br/>
          <label for="email">Email:</label>
          <input type="email" id="email" name="email" />
          <br/>
          <button type="submit" id="submitBtn">Submit</button>
        </form>
      </body></html>
    `);
  });
  
  app.post('/submitted', (req, res) => {
    const { username, email } = req.body;
    res.send(`
      <!DOCTYPE html>
      <html><head><title>Submitted</title></head>
      <body>
        <h1>Form Submitted Successfully</h1>
        <p id="username">Username: ${username || ''}</p>
        <p id="email">Email: ${email || ''}</p>
      </body></html>
    `);
  });

  // A form whose POST answers slower than a click's timeout: counts each
  // submit per id, so a test can see whether the click submitted twice.
  const slowSubmits = new Map();
  app.get('/slow-form', (req, res) => {
    const id = String(req.query.id || '');
    res.send(`
      <!DOCTYPE html>
      <html><head><title>Slow Form</title></head>
      <body>
        <form method="post" action="/slow-submit?id=${encodeURIComponent(id)}">
          <button type="submit" id="slowSubmit">Submit</button>
        </form>
      </body></html>
    `);
  });

  app.post('/slow-submit', (req, res) => {
    const id = String(req.query.id || '');
    slowSubmits.set(id, (slowSubmits.get(id) || 0) + 1);
    setTimeout(() => {
      res.send('<!DOCTYPE html><html><head><title>Slow Submitted</title></head><body><h1>Slow Submitted</h1></body></html>');
    }, 5000);
  });

  app.get('/slow-submit-count', (req, res) => {
    res.json({ count: slowSubmits.get(String(req.query.id || '')) || 0 });
  });

  // A button whose handler blocks the page for longer than a click's timeout
  // and navigates nowhere: counts each click per id. With ?overlay=ms, a
  // full-page overlay covers the button for that long first.
  const slowHandlerClicks = new Map();
  app.get('/slow-handler', (req, res) => {
    const id = encodeURIComponent(String(req.query.id || ''));
    const overlay = Number(req.query.overlay) || 0;
    res.send(`
      <!DOCTYPE html>
      <html><head><title>Slow Handler</title></head>
      <body>
        <button id="slowHandler">Pay</button>
        ${overlay ? '<div id="overlay" style="position:fixed;inset:0">Loading</div>' : ''}
        <script>
          document.getElementById('slowHandler').addEventListener('click', () => {
            navigator.sendBeacon('/slow-handler-click?id=${id}');
            const start = Date.now();
            while (Date.now() - start < 4500);
          });
          setTimeout(() => document.getElementById('overlay')?.remove(), ${overlay});
        </script>
      </body></html>
    `);
  });

  app.post('/slow-handler-click', (req, res) => {
    const id = String(req.query.id || '');
    slowHandlerClicks.set(id, (slowHandlerClicks.get(id) || 0) + 1);
    res.status(204).end();
  });

  app.get('/slow-handler-count', (req, res) => {
    res.json({ count: slowHandlerClicks.get(String(req.query.id || '')) || 0 });
  });

  app.get('/structure', (req, res) => {
    res.send(`
      <!DOCTYPE html>
      <html><head><title>Structure Test</title></head>
      <body>
        <form id="report-filters" method="get">
          <label for="period">Period</label>
          <select id="period" name="period"><option value="month">Month</option><option value="year" selected>Year</option></select>
          <label for="from">From</label><input id="from" name="from" value="2022-01-01" />
          <input id="api_token" name="api_token" value="must-not-appear" />
          <button id="show-report" type="submit">Show Report</button>
        </form>
        <table id="sales"><thead><tr><th>Product</th><th>Quantity</th></tr></thead><tbody><tr><td>Yoga ball</td><td>7</td></tr></tbody></table>
      </body></html>
    `);
  });
  
  // Page with refresh counter (to verify refresh actually works)
  let refreshCount = 0;
  app.get('/refresh-test', (req, res) => {
    refreshCount++;
    res.send(`
      <!DOCTYPE html>
      <html><head><title>Refresh Test</title></head>
      <body>
        <h1>Refresh Counter</h1>
        <p id="count">Count: ${refreshCount}</p>
      </body></html>
    `);
  });
  
  // Reset refresh counter (for test isolation)
  app.post('/reset-refresh-count', (req, res) => {
    refreshCount = 0;
    res.json({ ok: true });
  });
  
  // Page with a low-level drag target. The endpoint test asserts browser mouse
  // events arrive at the page and that the final mouseup lands in the target.
  app.get('/drag', (req, res) => {
    res.send(`
      <!DOCTYPE html>
      <html><head><title>Drag Test</title>
      <style>
        body { margin: 0; font-family: sans-serif; }
        #source, #target { position: absolute; top: 100px; width: 100px; height: 80px; }
        #source { left: 40px; background: #4a90e2; color: white; }
        #target { left: 400px; background: #ddd; border: 2px dashed #555; }
      </style>
      </head>
      <body>
        <div id="source">Drag source</div>
        <div id="target">Drop target</div>
        <p id="status">idle</p>
        <script>
          const source = document.getElementById('source');
          const target = document.getElementById('target');
          const status = document.getElementById('status');
          let pressed = false;
          let moves = 0;
          source.addEventListener('mousedown', () => {
            pressed = true;
            moves = 0;
            status.textContent = 'pressed';
          });
          document.addEventListener('mousemove', () => {
            if (pressed) moves += 1;
          });
          document.addEventListener('mouseup', (event) => {
            if (!pressed) return;
            pressed = false;
            const box = target.getBoundingClientRect();
            const landed = event.clientX >= box.left && event.clientX <= box.right &&
              event.clientY >= box.top && event.clientY <= box.bottom;
            status.textContent = (landed ? 'dropped:' : 'missed:') + moves;
          });
        </script>
      </body></html>
    `);
  });

  // Page with clickable button
  app.get('/click', (req, res) => {
    res.send(`
      <!DOCTYPE html>
      <html><head><title>Click Test</title></head>
      <body>
        <h1>Click Test Page</h1>
        <button id="clickMe">Click Me</button>
        <div id="result"></div>
        <script>
          document.getElementById('clickMe').addEventListener('click', () => {
            document.getElementById('result').textContent = 'Button was clicked!';
          });
        </script>
      </body></html>
    `);
  });

  app.get('/click-refs', (req, res) => {
    res.send(`
      <!DOCTYPE html>
      <html><head><title>Click Ref Test</title></head>
      <body>
        <nav><button type="button" id="navigation" onclick="result.textContent = 'Wrong navigation button'">Documents</button></nav>
        <button type="button" id="unnamed" onclick="result.textContent = 'Clicked unnamed button'"><img alt=""></button>
        <button type="button" id="save-all" onclick="result.textContent = 'Clicked Save all'">Save all</button>
        <button type="button" id="save" onclick="result.textContent = 'Clicked Save'">Save</button>
        <p id="result">Pending</p>
      </body></html>
    `);
  });

  app.get('/click-refs-frame', (req, res) => {
    res.send(`
      <!DOCTYPE html>
      <html><head><title>Click Frame Ref Test</title></head>
      <body>
        <iframe title="Ref Test" name="ref-test" src="/click-refs-frame-content"></iframe>
      </body></html>
    `);
  });

  app.get('/click-refs-frame-content', (req, res) => {
    res.send(`
      <!DOCTYPE html>
      <html><head><title>Click Frame Content</title></head>
      <body>
        <button type="button" onclick="result.textContent = 'Wrong frame button'">Documents</button>
        <button type="button" onclick="result.textContent = 'Clicked unnamed frame button'"><img alt=""></button>
        <p id="result">Pending</p>
      </body></html>
    `);
  });
  
  // Echo endpoint for macro expansion testing - echoes the full request URL
  app.get('/echo-url', (req, res) => {
    res.send(`
      <!DOCTYPE html>
      <html><head><title>Echo URL</title></head>
      <body>
        <h1>URL Echo</h1>
        <pre id="url">${req.originalUrl}</pre>
        <pre id="query">${JSON.stringify(req.query)}</pre>
      </body></html>
    `);
  });
  
  // Page with a distinctive red box for screenshot content verification
  app.get('/redbox', (req, res) => {
    res.send(`
      <!DOCTYPE html>
      <html><head><title>Red Box</title>
      <style>
        body { margin: 0; padding: 0; background: white; }
        #box { width: 200px; height: 200px; background: #ff0000; margin: 50px auto; }
      </style>
      </head>
      <body>
        <div id="box"></div>
      </body></html>
    `);
  });

  // Page with a simple image for /images endpoint tests
  app.get('/images-page', (req, res) => {
    res.send(`
      <!DOCTYPE html>
      <html><head><title>Images Page</title></head>
      <body>
        <h1>Images</h1>
        <img alt="Sample" src="data:image/png;base64,${samplePngBase64}" />
      </body></html>
    `);
  });

  app.get('/bare-image', (req, res) => {
    res.type('png').send(Buffer.from(samplePngBase64, 'base64'));
  });

  // Page and endpoint for download capture tests
  app.get('/download-page', (req, res) => {
    res.send(`
      <!DOCTYPE html>
      <html><head><title>Download Page</title></head>
      <body>
        <h1>Download</h1>
        <a id="downloadLink" href="/download-file">Download file</a>
      </body></html>
    `);
  });

  app.get('/download-file', (req, res) => {
    const body = 'hello from camofox test download\n';
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Disposition', 'attachment; filename="hello.txt"');
    res.send(body);
  });

  app.get('/inline-document.pdf', (req, res) => {
    // Small valid PDF fixture. No Content-Disposition means Firefox displays it inline.
    const pdf = '%PDF-1.1\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Count 0>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n';
    res.type('application/pdf').send(pdf);
  });

  // Page with a direct file input for upload endpoint tests
  app.get('/upload', (req, res) => {
    res.send(`
      <!DOCTYPE html>
      <html><head><title>Upload Test</title></head>
      <body>
        <h1>Upload Test Page</h1>
        <input type="file" id="fileInput" />
        <output id="selected">No file selected</output>
        <script>
          document.getElementById('fileInput').addEventListener('change', (event) => {
            const [file] = event.target.files;
            document.getElementById('selected').textContent = file ? file.name : 'No file selected';
          });
        </script>
      </body></html>
    `);
  });

  app.get('/large-page', (req, res) => {
    const count = parseInt(req.query.count) || 500;
    const items = Array.from({ length: count }, (_, i) =>
      `<div role="listitem" aria-label="Product ${i}">
        <a href="/product/${i}">Product ${i} - Premium Widget Model ${i}</a>
        <span>$${(9.99 + i * 0.5).toFixed(2)}</span>
        <span>★★★★☆ (${100 + i} reviews)</span>
        <p>Lorem ipsum dolor sit amet, consectetur adipiscing elit. Sed do eiusmod tempor incididunt ut labore et dolore magna aliqua.</p>
      </div>`
    ).join('\n');
    res.send(`
      <!DOCTYPE html>
      <html><head><title>Large Product Listing</title></head>
      <body>
        <header>
          <h1>Product Search Results</h1>
          <input type="search" placeholder="Search products..." />
        </header>
        <main>
          <div role="list">
            ${items}
          </div>
        </main>
        <nav aria-label="Pagination">
          <a href="/large-page?page=1">Previous</a>
          <a href="/large-page?page=1">1</a>
          <a href="/large-page?page=2">2</a>
          <a href="/large-page?page=3">3</a>
          <a href="/large-page?page=2">Next</a>
        </nav>
      </body></html>
    `);
  });

  // Element that appears late, plus one that is present but hidden (wait selector tests)
  app.get('/late-element', (req, res) => {
    const delay = Number(req.query.delay) || 1500;
    res.send(`
      <!DOCTYPE html>
      <html><head><title>Late Element</title></head>
      <body>
        <h1>Late element</h1>
        <div id="hidden-box" style="display:none">Hidden</div>
        <script>setTimeout(() => {
          const el = document.createElement('div');
          el.id = 'late';
          el.textContent = 'Arrived';
          document.body.appendChild(el);
        }, ${delay});</script>
      </body></html>
    `);
  });

  // Page with scrollable content
  app.get('/scroll', (req, res) => {
    const items = Array.from({ length: 100 }, (_, i) => `<p id="item${i}">Item ${i}</p>`).join('\n');
    res.send(`
      <!DOCTYPE html>
      <html><head><title>Scroll Test</title></head>
      <body style="height: 5000px;">
        <h1>Scroll Test Page</h1>
        ${items}
        <div id="bottom">Bottom of page</div>
      </body></html>
    `);
  });

  // Page with target=_blank link and window.open button (popup test)
  app.get('/popup-source', (req, res) => {
    res.send(`
      <!DOCTYPE html>
      <html><head><title>Popup Source</title></head>
      <body>
        <h1>Popup Source Page</h1>
        <a id="blankLink" href="/popup-target" target="_blank">Open in new tab</a>
        <button id="openBtn" onclick="window.open('/popup-target', '_blank')">window.open</button>
      </body></html>
    `);
  });

  app.get('/popup-target', (req, res) => {
    const closesItself = req.query.close === '1';
    res.send(`
      <!DOCTYPE html>
      <html><head><title>Popup Target</title></head>
      <body>
        <h1>Popup Target Page</h1>
        <p>This page was opened as a popup.</p>
        ${closesItself ? '<script>setTimeout(() => window.close(), 50)</script>' : ''}
      </body></html>
    `);
  });
  
  return app;
}

async function startTestSite(preferredPort = 0) {
  const app = createTestApp();
  
  return new Promise((resolve, reject) => {
    server = app.listen(preferredPort, () => {
      port = server.address().port;
      console.log(`Test site running on port ${port}`);
      resolve(port);
    });
    server.on('error', reject);
  });
}

async function stopTestSite() {
  if (server) {
    return new Promise((resolve) => {
      server.close(() => {
        server = null;
        port = null;
        resolve();
      });
    });
  }
}

function getTestSiteUrl() {
  if (!port) throw new Error('Test site not started');
  return `http://localhost:${port}`;
}

export {
  startTestSite,
  stopTestSite,
  getTestSiteUrl
};
