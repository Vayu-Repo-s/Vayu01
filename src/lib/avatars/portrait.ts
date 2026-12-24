import type * as peeps from "@dicebear/open-peeps";

// Open Peeps by Pablo Stanley (CC0). Keep this ordering stable for stored v1 URLs.
const heads = [
  "afro", "bun", "flatTop", "longCurly", "hatBeanie", "bangs", "short1", "cornrows",
  "long", "bantuKnots", "pomp", "mediumBangs", "twists", "grayShort", "buns", "hijab",
  "dreads1", "mediumStraight", "noHair1", "longAfro", "short3", "mohawk", "medium1", "turban",
  "grayBun", "short5", "bangs2", "hatHip", "cornrows2", "longBangs", "flatTopLong", "medium3",
  "dreads2", "grayMedium", "shaved1", "mediumBangs3", "twists2", "bun2", "short2", "mohawk2",
] as const;
const faces = [
  "smile", "calm", "smileBig", "cute", "serious", "lovingGrin1",
  "smileTeethGap", "eyesClosed", "lovingGrin2", "smileLOL", "cheeky", "explaining",
] as const;
const glasses = [null, "glasses", "glasses2", "glasses3", "glasses4", "glasses5"] as const;
const beards = [null, "full", "goatee1", "moustache2"] as const;
export const colors = ["dbeafe", "fce3d4", "d9f0e5", "e8e0fc", "faeac3", "f6dce6", "d6eff3"];

export function portraitOptions(id: number): peeps.Options {
  const head = id % heads.length;
  const group = Math.floor(id / heads.length);
  const variant = Math.floor(group / faces.length);
  const eyewear = glasses[(variant + (head % 3 === 0 ? 1 + head % 5 : 0)) % glasses.length];
  const beard = beards[Math.floor(variant / glasses.length)];
  return {
    head: [heads[head]],
    face: [faces[(group + head) % faces.length]],
    maskProbability: 0,
    accessories: eyewear ? [eyewear] : [],
    accessoriesProbability: eyewear ? 100 : 0,
    facialHair: beard ? [beard] : [],
    facialHairProbability: beard ? 100 : 0,
  };
}
