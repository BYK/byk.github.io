/**
 * Where byk.im's records live in the @byk.im atproto account. Plain JavaScript, because the
 * site, the publish script and the photos Worker all need to agree on these addresses.
 */

/** DID of the `@byk.im` account (resolved from the handle). */
export const PUBLICATION_DID = "did:plc:kl3s4yablm3fgnxfkn47uy5r";

const TID_ALPHABET = "234567abcdefghijklmnopqrstuvwxyz";
const TID_MASK = (1n << 63n) - 1n;

/**
 * Hash a name into a valid TID, the kind of record key that standard.site requires. The hash is
 * deliberately deterministic: the same post or album must have the same AT-URI after every
 * build. TIDs are 64-bit values encoded in sortable base32; keeping the top bit clear also
 * guarantees that the first character is in the valid range.
 *
 * @param {string} name
 */
export function recordKey(name) {
  if (!name) throw new Error("Cannot derive a record key from an empty name.");
  let hash = 14695981039346656037n; // FNV-1a 64-bit offset basis
  for (const byte of new TextEncoder().encode(name)) {
    hash ^= BigInt(byte);
    hash = BigInt.asUintN(64, hash * 1099511628211n); // FNV-1a prime
  }
  hash &= TID_MASK;
  let key = "";
  for (let index = 0; index < 13; index += 1) {
    key = TID_ALPHABET[Number(hash & 31n)] + key;
    hash >>= 5n;
  }
  return key;
}

/** The photo albums are a publication of their own, so people can follow either one. */
export const PHOTOS_PUBLICATION_NAME = "Stare at BYK's";
export const PHOTOS_PUBLICATION_RKEY = recordKey("photos");
export const PHOTOS_PUBLICATION_URI = `at://${PUBLICATION_DID}/site.standard.publication/${PHOTOS_PUBLICATION_RKEY}`;

/** @param {string} slug */
export const albumRkey = (slug) => recordKey(`photos/${slug}`);

/** @param {string} slug */
export const albumUri = (slug) => `at://${PUBLICATION_DID}/site.standard.document/${albumRkey(slug)}`;

/**
 * The standard.site document for one album in photos.byk.im/albums.json.
 *
 * @param {{ slug: string, title: string, count: number }} album
 * @param {string} publishedAt ISO 8601 timestamp
 */
export const albumRecord = ({ slug, title, count }, publishedAt) => ({
  $type: "site.standard.document",
  site: PHOTOS_PUBLICATION_URI,
  path: `/${slug}`,
  title,
  description: count === 1 ? "1 photo" : `${count} photos`,
  publishedAt,
  tags: ["photos"],
});
