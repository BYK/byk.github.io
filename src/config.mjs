export default {
  title: "Read at BYK's",
  description:
    "Random ramblings of a software engineer. Mostly about software, sometimes about life.",
  defaultOgImage: "./logo.png",
  // From Loops: Forms > Settings > Form Endpoint, the part after newsletter-form/.
  loopsFormId: "cmybi2z0u0j0z0k7o9n48slfj",
  latestPosts: 3,
  postsPerPage: 5,
  url: "https://byk.im",
  // Serves the albums and images for /photos. See workers/photos.
  photos: "https://photos.byk.im",
  // Stores and serves comments. See workers/comments.
  comments: "https://comments.byk.im",
  // Page views, errors and page speed, in Sentry. Meant to be public. "" turns them off.
  sentryDsn:
    "https://64738c0561e2134641d35653a448c73c@o275100.ingest.us.sentry.io/4512698631127040",
  // Where on this site the browser sends them, so that ad blockers leave them alone. The Worker
  // in workers/stats answers here, and its wrangler.jsonc has the same path.
  statsPath: "/hello",
  // Lets Chrome confirm commenters' email addresses. See workers/comments/README.md.
  // Runs out on 2 March 2027.
  chromeTrialToken:
    "ArUzob+o4VnWz42u02dYSLAw2XfJ2KW3QBrm+2ec8IJYQXBxpWiuxuo/RX/AcaQilw34ET0yPDgysPFHh5aCkA0AAABseyJvcmlnaW4iOiJodHRwczovL2J5ay5pbTo0NDMiLCJmZWF0dXJlIjoiRW1haWxWZXJpZmljYXRpb25Qcm90b2NvbCIsImV4cGlyeSI6MTgwMzk0NTYwMCwiaXNTdWJkb21haW4iOnRydWV9",
  social: {
    facebook: "https://www.facebook.com/madBYK/",
    github: "https://github.com/BYK",
    instagram: "https://www.instagram.com/madbyk_/",
    twitter: "https://twitter.com/madbyk",
    bsky: "https://bsky.app/profile/byk.im",
    flickr: "https://www.flickr.com/photos/bykaya/",
  },
};
