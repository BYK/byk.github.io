/** What people's account servers call this Worker when they vouch for somebody. Used by the site and the widget too. */

/** The only thing that they can vouch for here. */
export const SIGN_IN_METHOD = "im.byk.signIn";

const didOf = (origin: string) => `did:web:${encodeURIComponent(new URL(origin).host)}`;
export const serviceOf = (origin: string) => `${didOf(origin)}#comments`;

/** The permission for that, and for nothing else. */
export const signInScope = (origin: string) => `rpc:${SIGN_IN_METHOD}?aud=${serviceOf(origin).replace("#", "%23")}`;

/** Served at /.well-known/did.json, which is where that name is looked up. */
export const didDocument = (origin: string) => ({
  "@context": ["https://www.w3.org/ns/did/v1"],
  id: didOf(origin),
  service: [{ id: "#comments", type: "SiteComments", serviceEndpoint: origin }],
});
