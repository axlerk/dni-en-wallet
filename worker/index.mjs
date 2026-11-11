/* Cloudflare Worker: firma pases .pkpass. La PWA estática la sirve Workers Static Assets (wrangler.toml → [assets]),
 * así que acá solo llegan /api/* y lo que no matchea ningún archivo.
 * Nada se persiste. Certificados por secrets en base64: WWDR_PEM_B64, SIGNER_CERT_PEM_B64, SIGNER_KEY_PEM_B64.
 */
import { fromBase64, signClientPass } from '../server/pkpass.mjs';
import { PASS_ASSETS_B64 } from '../public/pass-assets.js';

const ASSETS = Object.fromEntries(Object.entries(PASS_ASSETS_B64).map(([k, v]) => [k, fromBase64(v)]));
const td = new TextDecoder();
const toBase64 = (u8) => btoa(String.fromCharCode(...u8));

function certsFrom(env) {
  if (!env.WWDR_PEM_B64 || !env.SIGNER_CERT_PEM_B64 || !env.SIGNER_KEY_PEM_B64) return null;
  return {
    wwdrPem: td.decode(fromBase64(env.WWDR_PEM_B64)),
    signerCertPem: td.decode(fromBase64(env.SIGNER_CERT_PEM_B64)),
    signerKeyPem: td.decode(fromBase64(env.SIGNER_KEY_PEM_B64)),
  };
}

// Contador de pases firmados: un evento por firma exitosa, con el nombre del camino y nada más.
// Sin IP, sin campos del documento, sin serial. Si el binding no está (wrangler dev), no cuenta.
const contar = (env, camino) => env.PASES?.writeDataPoint({ blobs: [camino], indexes: [camino] });

// _headers solo cubre los archivos estáticos: las respuestas de la API necesitan sus propias cabeceras.
const SEGURIDAD = {
  'X-Content-Type-Options': 'nosniff',
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
};
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { ...SEGURIDAD, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
const text = (msg, status) => new Response(msg, { status, headers: { ...SEGURIDAD, 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const cfg = { passTypeId: env.PASS_TYPE_ID, teamId: env.TEAM_ID, orgName: env.ORG_NAME || 'DNI en Wallet' };
    try {
      if (req.method === 'GET' && url.pathname === '/api/health') {
        return json({ ok: true, signing: Boolean(certsFrom(env)), passTypeId: cfg.passTypeId, teamId: cfg.teamId, orgName: cfg.orgName });
      }
      // El teléfono arma el pase entero; acá solo entran los campos del formulario y los hashes del strip, nunca la imagen.
      if (req.method === 'POST' && url.pathname === '/api/sign') {
        // Solo desde nuestra propia página: el navegador manda Origin en todo POST hecho con fetch, así que se
        // exige y tiene que ser el nuestro. No frena a quien lo falsifique con curl; sí evita que otro sitio use
        // el firmador desde el navegador de un visitante, y que un pedido sin Origin pase sin más.
        if (req.headers.get('Origin') !== url.origin) return text('Origen no permitido', 403);
        // Freno por IP. Si el binding no está (wrangler dev viejo), seguimos: no es una barrera de seguridad.
        const ip = req.headers.get('CF-Connecting-IP') || 'sin-ip';
        const allowed = env.SIGN_LIMITER ? (await env.SIGN_LIMITER.limit({ key: ip })).success : true;
        if (!allowed) return text('Demasiados pases seguidos, probá en unos segundos', 429);
        // Se rechaza por Content-Length antes de leer nada; la comprobación sobre el texto cubre el resto.
        if (Number(req.headers.get('Content-Length')) > 8192) return text('Body demasiado grande', 413);
        const raw = await req.text();
        if (raw.length > 8192) return text('Body demasiado grande', 413);
        let body;
        try { body = JSON.parse(raw); } catch { return text('Body no es JSON', 400); }
        if (!body || typeof body !== 'object' || Array.isArray(body)) return text('Body no es un objeto', 400);
        const out = await signClientPass({ cfg, certs: certsFrom(env), assets: ASSETS, fields: body.fields, strips: body.strips });
        contar(env, 'sign');
        return json({
          passJson: td.decode(out.passJson),
          manifest: td.decode(out.manifestBytes),
          signature: toBase64(out.signature),
          serial: out.serial,
        });
      }
      return text('Not found', 404);
    } catch (e) {
      const status = e.status || 500;
      if (status >= 500) console.error('[pass]', e);
      return text(status >= 500 ? 'Error al generar el pase' : e.message, status);
    }
  },
};
