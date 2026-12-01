import { query, mutation, internalMutation, type MutationCtx } from './_generated/server';
import { v, ConvexError } from 'convex/values';
import type { Doc, Id } from './_generated/dataModel';
import { requireAdmin } from './access';
import { emptyProduct, pdfLanguages, productError, type ProductInput } from '../lib/products';

const productData = v.object({
    type: v.union(v.literal('kit'), v.literal('pdf'), v.literal('objet')), title: v.string(), description: v.string(), status: v.string(),
    price: v.union(v.number(), v.null()), shopUrl: v.string(), coverUrl: v.string(), linkedKitId: v.string(),
    contents: v.array(v.object({ id: v.string(), name: v.string(), notes: v.string() })),
    materials: v.array(v.object({
        id: v.string(), name: v.string(), quantity: v.string(), purpose: v.union(v.literal('kit'), v.literal('atelier')),
        unitCost: v.union(v.number(), v.null()), bought: v.boolean(), notes: v.string(),
        links: v.array(v.object({ id: v.string(), shop: v.string(), url: v.string(), note: v.string() })),
    })),
    pdfs: v.object({
        fr: v.optional(v.object({ id: v.string(), label: v.string(), url: v.string(), storageId: v.optional(v.id('_storage')) })),
        en: v.optional(v.object({ id: v.string(), label: v.string(), url: v.string(), storageId: v.optional(v.id('_storage')) })),
        es: v.optional(v.object({ id: v.string(), label: v.string(), url: v.string(), storageId: v.optional(v.id('_storage')) })),
    }),
    tasks: v.array(v.object({ id: v.string(), title: v.string(), done: v.boolean() })),
});

const storageIds = (pdfs: Doc<'products'>['pdfs']) => pdfLanguages.map(l => pdfs[l]?.storageId).filter((s): s is Id<'_storage'> => !!s);
const deleteFiles = async (ctx: MutationCtx, ids: Id<'_storage'>[], keep = new Set<string>()) => { for (const id of ids) if (!keep.has(id)) await ctx.storage.delete(id); };

export const list = query({
    args: {}, handler: async (ctx) => {
        await requireAdmin(ctx);
        const products = await ctx.db.query('products').order('desc').collect();
        return await Promise.all(products.map(async p => ({
            ...p, pdfs: Object.fromEntries(await Promise.all(pdfLanguages.flatMap(l => p.pdfs[l] ? [(async () => [l, { ...p.pdfs[l]!, fileUrl: p.pdfs[l]!.storageId ? await ctx.storage.getUrl(p.pdfs[l]!.storageId!) : null }] as const)()] : []))),
        })));
    }
});

export const save = mutation({
    args: { id: v.optional(v.id('products')), revision: v.optional(v.number()), data: productData }, handler: async (ctx, { id, revision, data }) => {
        await requireAdmin(ctx);
        const error = productError(data as ProductInput); if (error) throw new ConvexError(error);
        const clean = { ...data, title: data.title.trim() };
        if (!id) return await ctx.db.insert('products', { ...clean, revision: 1, updatedAt: Date.now() });
        const before = await ctx.db.get(id); if (!before) throw new ConvexError('Produit introuvable.');
        if (before.revision !== revision) throw new ConvexError('Ce produit a été modifié dans une autre session. Rechargez-le avant d’enregistrer.');
        await deleteFiles(ctx, storageIds(before.pdfs), new Set(storageIds(clean.pdfs)));
        await ctx.db.patch(id, { ...clean, revision: before.revision + 1, updatedAt: Date.now() });
        return id;
    }
});

export const remove = mutation({
    args: { id: v.id('products'), revision: v.number() }, handler: async (ctx, { id, revision }) => {
        await requireAdmin(ctx);
        const product = await ctx.db.get(id); if (!product) throw new ConvexError('Produit introuvable.');
        if (product.revision !== revision) throw new ConvexError('Ce produit a changé. Rechargez-le.');
        await deleteFiles(ctx, storageIds(product.pdfs));
        await ctx.db.delete(id);
    }
});

export const generateUploadUrl = mutation({
    args: {}, handler: async (ctx) => { await requireAdmin(ctx); return await ctx.storage.generateUploadUrl(); }
});

/** Import en ligne de commande : crée les produits dont le titre n'existe pas encore et relie un kit d'espace brodeuses quand un seul titre correspond au motif. */
export const importDrafts = internalMutation({
    args: { products: v.array(v.object({ type: v.union(v.literal('kit'), v.literal('pdf')), title: v.string(), status: v.optional(v.string()), motif: v.optional(v.string()) })) },
    handler: async (ctx, { products }) => {
        const existing = new Set((await ctx.db.query('products').collect()).map(p => p.title.trim().toLowerCase()));
        const kits = await ctx.db.query('kits').collect();
        const created: string[] = [], skipped: string[] = [];
        for (const item of products) {
            const title = item.title.trim();
            if (existing.has(title.toLowerCase())) { skipped.push(title); continue; }
            const base = emptyProduct(item.type);
            const matches = item.type === 'kit' && item.motif ? kits.filter(k => k.title.toLowerCase().includes(item.motif!.toLowerCase())) : [];
            const data = { ...base, pdfs: {}, title, status: item.status ?? base.status, linkedKitId: matches.length === 1 ? matches[0]!._id : '' };
            const error = productError(data); if (error) throw new ConvexError(`${title} : ${error}`);
            await ctx.db.insert('products', { ...data, revision: 1, updatedAt: Date.now() });
            existing.add(title.toLowerCase()); created.push(title);
        }
        return { created, skipped };
    }
});

/** En ligne de commande : donne aux produits sans image la couverture du kit relié, ou du kit au même titre (tirets et casse ignorés). */
export const linkCovers = internalMutation({
    args: {}, handler: async (ctx) => {
        const key = (s: string) => s.toLowerCase().replace(/[‐-―-]/g, '-').replace(/\s+/g, ' ').trim();
        const kits = (await ctx.db.query('kits').collect()).filter(k => /^https:\/\//i.test(k.coverUrl));
        const linked: string[] = [], missing: string[] = [];
        for (const p of await ctx.db.query('products').collect()) {
            if (p.coverUrl) continue;
            const kit = kits.find(k => k._id === p.linkedKitId) ?? kits.find(k => key(k.title) === key(p.title));
            if (!kit) { missing.push(p.title); continue; }
            await ctx.db.patch(p._id, { coverUrl: kit.coverUrl, revision: p.revision + 1, updatedAt: Date.now() });
            linked.push(p.title);
        }
        return { linked, missing };
    }
});

/**
 * Import en ligne de commande d'une fiche complète préparée dans data/produits/*.json :
 *   node scripts/produits-import.mjs [--prod]
 * Crée le produit si aucun produit ne porte ce titre ; sinon ne touche à rien (la fiche du studio fait foi).
 */
export const importProduct = internalMutation({
    args: { product: v.object({
        type: v.union(v.literal('kit'), v.literal('pdf'), v.literal('objet')), title: v.string(), description: v.optional(v.string()), status: v.optional(v.string()), price: v.optional(v.union(v.number(), v.null())),
        contents: v.optional(v.array(v.object({ name: v.string(), notes: v.optional(v.string()) }))),
        materials: v.optional(v.array(v.object({ name: v.string(), quantity: v.optional(v.string()), purpose: v.optional(v.union(v.literal('kit'), v.literal('atelier'))), unitCost: v.optional(v.union(v.number(), v.null())), notes: v.optional(v.string()) }))),
        tasks: v.optional(v.array(v.string())),
    }) },
    handler: async (ctx, { product: p }) => {
        const title = p.title.trim();
        const taken = (await ctx.db.query('products').collect()).some(x => x.title.trim().toLowerCase() === title.toLowerCase());
        if (taken) return { created: null, skipped: title };
        const id = () => crypto.randomUUID();
        const base = emptyProduct(p.type);
        const data: ProductInput = {
            ...base, title, description: p.description ?? '', status: p.status ?? base.status, price: p.price ?? null,
            contents: (p.contents ?? []).map(c => ({ id: id(), name: c.name, notes: c.notes ?? '' })),
            materials: (p.materials ?? []).map(m => ({ id: id(), name: m.name, quantity: m.quantity ?? '', purpose: m.purpose ?? 'kit', unitCost: m.unitCost ?? null, bought: false, notes: m.notes ?? '', links: [] })),
            tasks: p.tasks ? p.tasks.map(t => ({ id: id(), title: t, done: false })) : base.tasks,
        };
        const error = productError(data); if (error) throw new ConvexError(`${title} : ${error}`);
        await ctx.db.insert('products', { ...data, pdfs: {}, revision: 1, updatedAt: Date.now() });
        return { created: title, skipped: null };
    }
});
