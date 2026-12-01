// Envoie dans la page Produits les fiches préparées dans data/produits/*.json.
//   node scripts/produits-import.mjs            → vers dev
//   node scripts/produits-import.mjs --prod     → vers la production
//   node scripts/produits-import.mjs a.json     → seulement ces fiches
// Un produit qui porte déjà ce titre n'est ni dupliqué ni modifié : la fiche du studio fait foi.
// On appelle le CLI Convex avec node directement : sous Windows, npx coupe les longues lignes de commande.
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
const prod = args.includes('--prod');
const dir = 'data/produits';
const picked = args.filter(a => !a.startsWith('--'));
const files = picked.length ? picked : existsSync(dir) ? readdirSync(dir).filter(f => f.endsWith('.json')).sort().map(f => join(dir, f)) : [];
let failed = 0;

for (const file of files) {
    const product = JSON.parse(readFileSync(file, 'utf8'));
    const r = spawnSync(process.execPath, ['node_modules/convex/bin/main.js', 'run', ...(prod ? ['--prod'] : []), 'products:importProduct', JSON.stringify({ product })], { encoding: 'utf8' });
    if (r.error) throw r.error;
    if (r.status !== 0) { failed++; console.error(`✗ ${file} : ${((r.stderr || r.stdout) ?? '').trim().split('\n').slice(-3).join(' ')}`); continue; }
    console.log(r.stdout.includes('"created": null') || r.stdout.includes('"created":null') ? `= ${product.title} existe déjà, laissé tel quel` : `✓ ${product.title} ajouté (${prod ? 'PROD' : 'dev'})`);
}
if (!files.length) console.log('Aucune fiche dans data/produits/.');
process.exit(failed ? 1 : 0);
