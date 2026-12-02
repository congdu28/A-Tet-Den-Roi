const http = require('http');
const fs = require('fs');
const path = require('path');
const { pipeline } = require('stream');
const statsHandler = require('./api/stats');

const PORT = process.env.PORT || 3000;
const ROOT_DIR = path.resolve(__dirname);

const MIME_TYPES = {
    '.html': 'text/html; charset=UTF-8',
    '.css': 'text/css; charset=UTF-8',
    '.js': 'application/javascript; charset=UTF-8',
    '.json': 'application/json; charset=UTF-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon',
    '.mp3': 'audio/mpeg',
    '.wav': 'audio/wav',
    '.ogg': 'audio/ogg',
    '.m4a': 'audio/mp4',
    '.woff2': 'font/woff2',
    '.woff': 'font/woff',
    '.ttf': 'font/ttf',
    '.webmanifest': 'application/manifest+json; charset=UTF-8'
};

const SECURITY_HEADERS = {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'SAMEORIGIN',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(self)',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'X-Permitted-Cross-Domain-Policies': 'none',
    'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data: blob: https:; media-src 'self' blob:; connect-src 'self' https://api.open-meteo.com https://ipwho.is https://nominatim.openstreetmap.org https://api.bigdatacloud.net https://photon.komoot.io; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'self'"
};

function isAllowedPublicPath(relPath) {
    const normalized = relPath.split(path.sep).join('/');
    // Deny dotfiles (.git, .gitignore, .env) and server/config/markdown files
    if (normalized.split('/').some(seg => seg.startsWith('.'))) return false;
    if (normalized === 'index.html' || normalized === 'sw.js') return true;
    return (
        normalized.startsWith('css/') ||
        normalized.startsWith('js/') ||
        normalized.startsWith('assets/')
    ) && !normalized.endsWith('.md');
}

const server = http.createServer((req, res) => {
    let decodedPath;
    try {
        const rawUrlPath = (req.url || '/').split('?')[0];
        decodedPath = decodeURIComponent(rawUrlPath);
    } catch {
        res.writeHead(400, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=UTF-8' });
        res.end('400 Bad Request');
        return;
    }

    if (decodedPath.includes('\0')) {
        res.writeHead(400, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=UTF-8' });
        res.end('400 Bad Request');
        return;
    }

    if (decodedPath === '/api/stats') {
        Promise.resolve(statsHandler(req, res)).catch((err) => {
            console.error('[server] /api/stats error:', err);
            if (!res.headersSent) {
                res.writeHead(500, { ...SECURITY_HEADERS, 'Content-Type': 'application/json; charset=UTF-8' });
            }
            res.end(JSON.stringify({ ok: false, error: 'Internal Server Error' }));
        });
        return;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=UTF-8' });
        res.end('405 Method Not Allowed');
        return;
    }

    let relativeTarget = decodedPath === '/' ? 'index.html' : decodedPath.replace(/^\/+/, '');
    if (relativeTarget === 'favicon.ico') {
        relativeTarget = 'assets/favicon-32x32.png';
    }

    const filePath = path.resolve(ROOT_DIR, relativeTarget);
    const relFromRoot = path.relative(ROOT_DIR, filePath);
    const normalizedRel = relFromRoot.split(path.sep).join('/');

    // Strict root confinement & public allowlist check
    if (
        !relFromRoot ||
        relFromRoot.startsWith('..') ||
        path.isAbsolute(relFromRoot) ||
        !isAllowedPublicPath(relFromRoot)
    ) {
        res.writeHead(403, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=UTF-8' });
        res.end('403 Forbidden');
        return;
    }

    fs.stat(filePath, (err, stats) => {
        if (err || !stats.isFile()) {
            res.writeHead(404, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=UTF-8' });
            res.end('404 Not Found');
            return;
        }

        const ext = path.extname(filePath).toLowerCase();
        const contentType = MIME_TYPES[ext] || 'application/octet-stream';
        const isNoCacheAsset = ext === '.html' || ext === '.webmanifest' || normalizedRel === 'sw.js';
        const cacheControl = isNoCacheAsset ? 'no-cache' : 'public, max-age=3600';
        const corpHeader = normalizedRel === 'assets/og-thumbnail.png' ? 'cross-origin' : 'same-origin';

        const baseHeaders = {
            ...SECURITY_HEADERS,
            'Cross-Origin-Resource-Policy': corpHeader,
            'Content-Type': contentType,
            'Accept-Ranges': 'bytes',
            'Cache-Control': cacheControl
        };

        // Support bounds-checked HTTP Range requests for audio seeking
        const range = req.headers.range;
        if (range) {
            const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
            if (!match || (match[1] === '' && match[2] === '')) {
                res.writeHead(416, { ...SECURITY_HEADERS, 'Content-Range': `bytes */${stats.size}` });
                res.end();
                return;
            }

            let start = match[1] === '' ? 0 : parseInt(match[1], 10);
            let end = match[2] === '' ? stats.size - 1 : parseInt(match[2], 10);
            if (match[1] === '' && match[2] !== '') {
                const suffixLen = parseInt(match[2], 10);
                start = Math.max(0, stats.size - suffixLen);
                end = stats.size - 1;
            }

            if (Number.isNaN(start) || Number.isNaN(end) || start < 0 || end >= stats.size || start > end) {
                res.writeHead(416, { ...SECURITY_HEADERS, 'Content-Range': `bytes */${stats.size}` });
                res.end();
                return;
            }

            const chunksize = (end - start) + 1;
            res.writeHead(206, {
                ...baseHeaders,
                'Content-Range': `bytes ${start}-${end}/${stats.size}`,
                'Content-Length': chunksize
            });
            if (req.method === 'HEAD') {
                res.end();
            } else {
                pipeline(fs.createReadStream(filePath, { start, end }), res, () => {});
            }
        } else {
            res.writeHead(200, {
                ...baseHeaders,
                'Content-Length': stats.size
            });
            if (req.method === 'HEAD') {
                res.end();
            } else {
                pipeline(fs.createReadStream(filePath), res, () => {});
            }
        }
    });
});

server.listen(PORT, () => {
    console.log(`🌸 Server Tết 2027 đang chạy tại: http://localhost:${PORT}`);
});
