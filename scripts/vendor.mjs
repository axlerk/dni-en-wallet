// Copia a public/vendor/ lo único que la página toma de npm: el decodificador ZXing y las tres
// pesas de Onest (subconjunto latino, que cubre el español). Corre en postinstall; public/vendor/ no está en git.
import { copyFileSync, mkdirSync } from 'node:fs';

const DEST = 'public/vendor';
const FILES = [
  ['node_modules/@zxing/library/umd/index.min.js', 'zxing-library.min.js'],
  ...[400, 500, 700].map((w) => [`node_modules/@fontsource/onest/files/onest-latin-${w}-normal.woff2`, `onest-latin-${w}.woff2`]),
];

mkdirSync(DEST, { recursive: true });
for (const [from, to] of FILES) copyFileSync(from, `${DEST}/${to}`);
console.log(`vendor: ${FILES.length} archivos en ${DEST}/`);
