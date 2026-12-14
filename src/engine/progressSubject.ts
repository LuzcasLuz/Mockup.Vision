import type { StructuralAnalysis } from './gemini/prompts';

// Only a known key enters progress state. Neither model text nor a brief or
// filename is ever interpolated into a status message.
const items = {
  poster: /\b(?:posters?|posteres|cartaz(?:es)?|lambes?|affiches?)\b/,
  box: /\b(?:box(?:es)?|caix(?:a|inha)s?|cartons?|caixotes?)\b/,
  magazine: /\b(?:revistas?|magazines?|catalogos?|catalogues?|catalogs?|brochuras?)\b/,
  book: /\b(?:books?|livros?|cadernos?|hardcovers?|paperbacks?|journals?|agendas?)\b/,
  card: /\b(?:cartao|cartoes|cards?|postcards?|postais|convites?|invitations?)\b/,
  flyer: /\b(?:flyers?|folhetos?|panfletos?|brochures?|leaflets?)\b/,
  sign: /\b(?:outdoors?|billboards?|placas?|letreiros?|fachadas?|signs?|signage|banners?|lightboxes?)\b/,
  sticker: /\b(?:stickers?|adesivos?|decals?)\b/,
  record: /\b(?:vinyl|vinis|vinil|lp|records?|album covers?)\b/,
  phone: /\b(?:celular(?:es)?|smartphones?|phones?|iphones?|android|galaxy|telemoveis|telemovel)\b/,
  laptop: /\b(?:laptops?|notebooks?|macbooks?)\b/,
  tablet: /\b(?:tablets?|ipads?)\b/,
  monitor: /\b(?:monitors?|monitores|tv|televisao|studio display)\b/,
  shirt: /\b(?:camisas?|camisetas?|camisolas?|(?:t ?)?shirts?|tees?|jerseys?)\b/,
  hoodie: /\b(?:hoodies?|moletons?|moletom|sweatshirts?)\b/,
  tote: /\b(?:totes?|eco ?bags?|bolsas? de (?:lona|algodao)|sacolas? de (?:lona|algodao))\b/,
  bag: /\b(?:sacolas?|bolsas?|sacos?|bags?|mochilas?|backpacks?)\b/,
  cap: /\b(?:bones?|caps?|hats?|chapeus?)\b/,
  bottle: /\b(?:garrafas?|garrafinhas?|frascos?|bottles?|flasks?)\b/,
  can: /\b(?:latas?|latinhas?|cans|can(?! (?:you|i|we|be|it|they|this|make|do)\b))\b/,
  jar: /\b(?:potes?|jars?)\b/,
  mug: /\b(?:canecas?|mugs?)\b/,
  cup: /\b(?:copos?|xicaras?|cups?)\b/,
  pouch: /\b(?:pouch(?:es)?|saches?|sachets?|pacotes?)\b/,
  tube: /\b(?:tubos?|bisnagas?|tubes?)\b/,
};
const materials = {
  screen: /\b(?:screens?|displays?|telas?)\b/,
  label: /\b(?:rotulos?|etiquetas?|labels?)\b/,
  package: /\b(?:embalagem|embalagens|packaging|packages?|packs?)\b/,
  paper: /\b(?:papel|papeis|paper|prints?|paginas?|pages?|spreads?|stationery|papelaria)\b/,
  fabric: /\b(?:tecidos?|algodao|fabric|cotton|roupas?|cloth|apparel)\b/,
};

export type ProgressSubject = keyof typeof items | keyof typeof materials | 'collection';

function firstMatch<T extends Record<string, RegExp>>(patterns: T, text: string) {
  let best: keyof T | undefined;
  let index = Infinity;
  for (const key in patterns) {
    const match = patterns[key].exec(text);
    if (match && match.index < index) {
      best = key;
      index = match.index;
    }
  }
  return best;
}

export function subjectFromText(input = ''): ProgressSubject | undefined {
  const text = input.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '')
    .replace(/[^a-z0-9]+/g, ' ').trim();
  const item = firstMatch(items, text);
  return item ?? firstMatch(materials, text);
}

export function subjectFromAnalysis(analysis: StructuralAnalysis, hint?: ProgressSubject): ProgressSubject | undefined {
  const found = new Set<ProgressSubject>();
  for (const part of analysis.placements ?? []) {
    const item = subjectFromText(part.product) ?? subjectFromText(part.description) ?? subjectFromText(part.role);
    if (item && item in items) found.add(item);
  }
  if (found.size > 1) return 'collection';
  const [item] = found;
  if (item) return item;
  const description = subjectFromText(analysis.objectDescription);
  if (description && (description in items)) return description;
  if (hint || description) return hint ?? description;
  switch (analysis.material) {
    case 'glass_screen': return 'screen';
    case 'kraft_cardboard': return 'package';
    case 'fabric': return 'fabric';
    case 'matte_paper': return 'paper';
  }
}
