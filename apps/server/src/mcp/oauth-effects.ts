/**
 * Storage promises settling is not proof that a rejected write did not commit.
 * A receipt retains ownership after any rejected write, even after drainage.
 * This tracker carries no authority and never suppresses the caller's error.
 */
export class OAuthEffects {
  private readonly pending = new Set<Promise<unknown>>();
  private uncertain = false;
  private initiated = 0;
  private firstFailure: unknown;

  watch<T>(effect: Promise<T>): Promise<T> {
    this.initiated++;
    const observed = effect.then(
      (value) => {
        this.pending.delete(observed);
        return value;
      },
      (error) => {
        this.pending.delete(observed);
        if (!this.uncertain) this.firstFailure = error;
        this.uncertain = true;
        throw error;
      },
    );
    this.pending.add(observed);
    return observed;
  }

  /** Even a provider catch/log must not erase the original owned failure. */
  failure(): { failed: false } | { failed: true; error: unknown } {
    return this.uncertain
      ? { failed: true, error: this.firstFailure }
      : { failed: false };
  }

  /** Includes additional effects registered by an already captured task. */
  async drain(): Promise<{ uncertain: boolean; initiated: number }> {
    while (this.pending.size) await Promise.allSettled([...this.pending]);
    return { uncertain: this.uncertain, initiated: this.initiated };
  }
}

/**
 * Start order is unchanged. Await every already-started branch, then rethrow
 * the same first rejection Promise.all would have exposed. A failure in one
 * branch never certifies that another has stopped writing.
 */
export async function settleOAuthBranches(
  effects: readonly Promise<unknown>[],
): Promise<void> {
  let failed = false;
  let first: unknown;
  await Promise.allSettled(
    effects.map((effect) =>
      effect.catch((error) => {
        if (!failed) {
          failed = true;
          first = error;
        }
        throw error;
      }),
    ),
  );
  if (failed) throw first;
}
