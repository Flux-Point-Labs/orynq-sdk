# Releasing

Woodpecker runs CI and publishes the npm packages. The pipelines are `.woodpecker/ci.yaml` and
`.woodpecker/release.yaml`.

## Publish a new version

1. Add a changeset to the feature pull request with `pnpm changeset`.
2. When the changes are ready to ship, run `pnpm changeset version` on a branch and open a version
   pull request. Nothing opens it automatically.
3. Merge it. The push to `main` runs `ci`, then `release`, which publishes every package version npm
   does not have yet and installs the published packages to check them.

## When publishing fails

Fix the cause, then merge the next reviewed pull request. That push publishes whatever is still
missing. The publish step refuses a restarted pipeline.

## The npm token

The publish step reads the `npm_token` repository secret in Woodpecker. The secret is limited to the
`push` event and to the image digest pinned in `release.yaml`. Keep both limits when you replace its
value.

npm caps tokens that can publish at 90 days. The token must have write access to the packages under
`@fluxpointstudios` and `@orynq`, and must bypass two-factor authentication. Replace it before it
expires.

npm answers an expired token with a 404, which looks like a missing package:

```
npm error code E404
npm error 404 Not Found - PUT https://registry.npmjs.org/@fluxpointstudios%2f<package> - Not found
```

If earlier releases published normally, check the token's expiry on npmjs.com under Access Tokens
first.
