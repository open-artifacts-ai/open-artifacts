export function noteForSlide(
  notes: Record<string, string>,
  id: string,
): string {
  return Object.hasOwn(notes, id) && notes[id]
    ? notes[id]
    : "No notes for this slide.";
}
