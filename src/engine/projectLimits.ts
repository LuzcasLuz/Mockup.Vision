export const MAX_PROJECT_IMAGES = 100;

export function checkProjectSize(count: number) {
  if (count < 1) throw new Error('Project has no images.');
  if (count > MAX_PROJECT_IMAGES) {
    throw new Error(`A project holds up to ${MAX_PROJECT_IMAGES} images. Start another project for the remaining photos.`);
  }
}

/** Older versions could write larger collections than they were able to reopen. */
export function recoveryParts(count: number) {
  return Array.from({ length: Math.ceil(count / MAX_PROJECT_IMAGES) }, (_, index) => {
    const start = index * MAX_PROJECT_IMAGES;
    const end = Math.min(start + MAX_PROJECT_IMAGES, count);
    return { start, end, label: end === start + 1 ? `Image ${end}` : `Images ${start + 1}–${end}` };
  });
}
