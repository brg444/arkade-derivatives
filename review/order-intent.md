# Can you trace the OrderIntent remainder in 15 minutes?

The question is whether this spend reads like a useful upstream fixture. The rest of the derivatives stack can wait.

1. **First three minutes.** After the setup in [CONTRIBUTING.md](../CONTRIBUTING.md), run `pnpm example:order-intent`. A wallet verifies a quote for 100,000 sats against 200,000 asset units. The first fill spends 40,000 sats for 80,000 units.
2. **Next five minutes.** Compare `examples/order-intent/index.mjs` with `packages/contracts/ark/primitives/order_intent.ark`. In `partialFill`, output 0 pays the user, output 1 carries the remaining 60,000 sats under the same script, and output 2 pays the solver. Check that the two alternative checkpoints both spend output 1 of the partial transaction.
3. **Next five minutes.** Run `node --test packages/sdk/dist/primitives/order-intent.test.js` and `(cd packages/contracts/go && go test -mod=readonly -count=1 -run TestPrimitivesOrderIntentNativeVM)`. Compare the four payment pairs, rounding and refund deadline with the script.
4. **Last two minutes.** Which parts would belong in a TypeScript fixture for a Go VM wrapper? Where did you have to leave the example to understand who can spend an output?

The example constructs unsigned transactions from synthetic inputs. The Go tests execute separate fixtures against the compiled leaves. See the [regtest observations](Regtest.md) for the live Bitcoin to asset path. Other payment pairs still need live coverage.
