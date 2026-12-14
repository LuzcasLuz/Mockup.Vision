import type { ProgressSubject } from '../../engine/progressSubject';
import type { AspectRatioOption, TargetResolution } from '../../types/mockup';
import { stageMessages } from './progressMessages';

// The brief, filename and model response never enter the copy. Only these
// curated names and details can appear in a product-specific message.
type Profile = [item: string, edges: string, texture: string, area: string];
const profiles: Record<ProgressSubject, Profile> = {
  box: ['the box', 'panel edges', 'cardboard folds', 'box faces'],
  poster: ['the poster', 'poster edges', 'paper grain', 'the poster'],
  magazine: ['the magazine', 'page edges', 'page curves', 'the pages'],
  book: ['the book', 'book edges', 'paper texture', 'the print'],
  card: ['the card', 'card corners', 'paper fibers', 'the card'],
  flyer: ['the flyer', 'flyer edges', 'paper grain', 'the flyer'],
  sign: ['the sign', 'sign edges', 'panel texture', 'the sign'],
  sticker: ['the sticker', 'cut lines', 'surface texture', 'the sticker'],
  record: ['the sleeve', 'sleeve edges', 'cover texture', 'the cover'],
  phone: ['the phone', 'screen edges', 'glass reflections', 'the screen'],
  laptop: ['the laptop', 'display edges', 'glass reflections', 'the display'],
  tablet: ['the tablet', 'screen edges', 'glass reflections', 'the screen'],
  monitor: ['the monitor', 'display edges', 'screen reflections', 'the display'],
  screen: ['the screen', 'screen edges', 'glass reflections', 'the display'],
  shirt: ['the shirt', 'shirt seams', 'fabric folds', 'the fabric'],
  hoodie: ['the hoodie', 'hoodie seams', 'fabric folds', 'the fabric'],
  tote: ['the tote', 'tote seams', 'fabric fibers', 'the tote'],
  bag: ['the bag', 'bag edges', 'bag folds', 'the bag'],
  cap: ['the cap', 'cap seams', 'fabric curves', 'the panel'],
  bottle: ['the bottle', 'bottle curves', 'surface highlights', 'the label'],
  can: ['the can', 'can edges', 'metal highlights', 'the wrap'],
  jar: ['the jar', 'jar curves', 'jar highlights', 'the label'],
  mug: ['the mug', 'mug curves', 'glaze highlights', 'the wrap'],
  cup: ['the cup', 'cup contours', 'surface details', 'the wrap'],
  pouch: ['the pouch', 'pouch seams', 'pouch folds', 'the pouch'],
  tube: ['the tube', 'tube edges', 'tube curves', 'the tube'],
  label: ['the label', 'label edges', 'label fibers', 'the label'],
  package: ['the package', 'pack edges', 'surface details', 'the print'],
  paper: ['the paper', 'paper edges', 'paper fibers', 'the paper'],
  fabric: ['the fabric', 'fabric edges', 'fabric folds', 'the fabric'],
  collection: ['the set', 'object edges', 'fine details', 'each item'],
};

function contextual(stage: string, [item, edges, detail, area]: Profile): string[] {
  switch (stage) {
    case 'Creating 16 previews':
      return ['Staging ' + item];
    case 'Creating multiple previews':
      return ['Framing ' + item, 'Lighting ' + item, 'Leaving room'];
    case 'Cropping previews':
      return ['Cropping ' + item];
    case 'Preparing your image':
    case 'Preparing your images':
      return ['Preparing ' + item];
    case 'Refining the scene':
      return ['Recreating ' + item, 'Matching the light', 'Preserving ' + edges];
    case 'Building fine detail':
      return ['Enlarging ' + item, 'Refining ' + edges];
    case 'Waiting for maps':
      return ['Queuing ' + item];
    case 'Identifying surfaces':
      return ['Locating ' + item, 'Reading ' + detail, 'Finding ' + area];
    case 'Separating surfaces':
      return ['Isolating ' + area, 'Tracing ' + edges];
    case 'Checking surfaces':
      return ['Checking ' + edges];
    case 'Creating print mask':
      return ['Masking ' + area, 'Following ' + edges];
    case 'Checking mask':
      return ['Checking ' + area];
    case 'Cleaning surfaces':
      return ['Clearing ' + area, 'Preserving ' + detail];
    case 'Preparing maps':
      return ['Mapping ' + item];
    case 'Tracing the cutout':
      return ['Outlining ' + item];
    case 'Mapping surface angles':
      return ['Mapping angles on ' + item];
    case 'Mapping depth':
      return ['Measuring depth'];
    case 'Isolating reflections':
      return ['Catching light on ' + item];
    case 'Fitting the projection':
      return ['Fitting ' + area, 'Aligning ' + edges];
    default: return [];
  }
}

interface Settings {
  hasReferences?: boolean;
  variationStrength?: number;
  aspectRatio?: AspectRatioOption;
  targetResolution?: TargetResolution;
}

function settingsMessages(stage: string, settings: Settings): string[] {
  const { hasReferences, variationStrength, aspectRatio, targetResolution } = settings;
  if (stage === 'Building fine detail' && (targetResolution === '4K' || targetResolution === '8K')) {
    return ['Scaling up to ' + targetResolution];
  }
  if (stage === 'Cropping previews' && aspectRatio) {
    return ['Framing for ' + aspectRatio];
  }
  if (stage !== 'Creating multiple previews') return [];
  const messages: string[] = [];
  if (hasReferences) messages.push('Matching your references', 'Watching the details');
  if (variationStrength !== undefined) {
    if (variationStrength < 0.34) messages.push('Making small moves', 'Nudging the frame');
    else if (variationStrength < 0.67) messages.push('Exploring angles', 'Playing with light');
    else messages.push('Trying bolder takes', 'Moving the lights');
  }
  if (aspectRatio) messages.push('Framing for ' + aspectRatio);
  return messages;
}

function shuffle(messages: string[], random: () => number) {
  for (let i = messages.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [messages[i], messages[j]] = [messages[j], messages[i]];
  }
}

// Always open with a clear phase description. Mix the other phrases once
// per visit, keeping the most relevant product and setup cues near the front.
export function progressPhrases(label: string, subject?: ProgressSubject, settings: Settings = {}, random?: () => number) {
  const stage = label.replace(/\s+/g, ' ').trim();
  const general: string[] = Object.hasOwn(stageMessages, stage) ? [...stageMessages[stage]] : [];
  if (!general.length) return [stage];
  const specific = subject ? contextual(stage, profiles[subject]) : [];
  const setup = settingsMessages(stage, settings);
  const first = specific.shift() ?? general.shift()!;
  if (random) for (const group of [general, setup, specific]) shuffle(group, random);
  const messages = [first, ...general];
  setup.forEach((message, i) => messages.splice(1 + i * 3, 0, message));
  specific.forEach((message, i) => messages.splice(2 + i * 3, 0, message));
  return messages;
}

// Keep short words with their noun and balance the two lines around the dots.
export function progressLines(title: string) {
  const words = title.trim().split(/\s+/);
  if (words.length < 2) return words;
  let split = 1, best = Infinity;
  for (let i = 1; i < words.length; i++) {
    const dangling = /^(a|an|the|your|each|and|for|of|on|to|with|from|in|at|16)$/i.test(words[i - 1]);
    const balance = Math.abs(words.slice(0, i).join(' ').length - words.slice(i).join(' ').length - 1);
    const score = balance + (dangling ? 10 : 0);
    if (score < best) { best = score; split = i; }
  }
  return [words.slice(0, split).join(' '), words.slice(split).join(' ')];
}

// Keep estimates close to the last milestone and reserve 99% for the actual batch.
export function estimateLimit(milestone: number) {
  return Math.min(98, milestone + 18);
}

// Only the visible number is interpolated. Batch state and completion remain independent.
export function advanceCounter(current: number, milestone: number, seconds: number) {
  const target = Math.min(99, milestone);
  if (current < target) {
    const speed = Math.min(24, Math.max(4, (target - current) * 1.35));
    return Math.min(target, current + speed * seconds);
  }
  const remaining = Math.max(0, estimateLimit(target) - current);
  return current + remaining * (1 - Math.exp(-seconds / 24));
}
