import { describe, expect, it } from "vitest";
import { GET } from "@/app/peeps/v1/[file]/route";
import { avatarUrlSchema } from "@/lib/validation/avatar";
import { isPeepPath, PEEP_COUNT } from "./peeps";
import { portraitOptions } from "./portrait";

const render = (file: string) => GET(new Request("http://localhost/"), { params: Promise.resolve({ file }) });

describe("Open Peeps portraits", () => {
  it("assigns distinct features even without color", () => {
    const features = new Set(Array.from({ length: PEEP_COUNT }, (_, id) => JSON.stringify(portraitOptions(id))));
    expect(features.size).toBe(11520);
    expect(new Set(Array.from({ length: 40 }, (_, id) => portraitOptions(id).head?.[0])).size).toBe(40);
  });

  it("renders stable local SVGs without allowing clients to assign them directly", async () => {
    for (const file of ["0.svg", "42.svg", "11519.svg"]) {
      expect(isPeepPath("/peeps/v1/" + file)).toBe(true);
      expect(avatarUrlSchema.safeParse("/peeps/v1/" + file).success).toBe(false);
      const response = await render(file);
      expect(response.headers.get("Content-Type")).toBe("image/svg+xml");
      const svg = await response.text();
      expect(svg).toContain("<svg");
      expect(svg).not.toMatch(/<script|<image|<foreignObject/i);
      expect(await (await render(file)).text()).toBe(svg);
    }
  });

  it.each(["01.svg", "-1.svg", "11520.svg", "1.png", "1.svg?x", "0.svg/../1.svg"])("rejects %s", async file => {
    expect((await render(file)).status).toBe(404);
  });
});
