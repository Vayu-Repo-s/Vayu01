import { createAvatar } from "@dicebear/core";
import * as peeps from "@dicebear/open-peeps";
import { isPeepPath } from "@/lib/avatars/peeps";

import { colors, portraitOptions } from "@/lib/avatars/portrait";

export async function GET(_request: Request, { params }: { params: Promise<{ file: string }> }) {
  const { file } = await params;
  if (!isPeepPath("/peeps/v1/" + file)) return new Response(null, { status: 404 });
  const id = Number(file.slice(0, -4));
  const svg = createAvatar(peeps, {
    ...portraitOptions(id),
    seed: String(id),
    backgroundColor: [colors[id % colors.length]],
    skinColor: ["fffaf3"],
    clothingColor: ["3c82f6", "546672", "7370aa", "547d72"],
  }).toString();
  return new Response(svg, { headers: {
    "Content-Type": "image/svg+xml",
    "Content-Security-Policy": "default-src 'none'; sandbox",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "public, max-age=31536000, immutable",
  } });
}
