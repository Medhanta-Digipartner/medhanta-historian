// TrueBatch editions the historian reads batch context from: one platform link (and one database URL) per edition.
// The link name is what a batch stores as its edition; screens show the product name.
export const EDITIONS = ['truebatch', 'truebatch_capsules', 'truebatch_injectables'] as const;
export type Edition = (typeof EDITIONS)[number];

export const EDITION_NAMES: Record<Edition, string> = {
  truebatch: 'TrueBatch Tablets',
  truebatch_capsules: 'TrueBatch Capsules',
  truebatch_injectables: 'TrueBatch Injectables',
};

/** "TrueBatch Capsules" for a batch from that edition; "TrueBatch" when the edition is not known. */
export const editionName = (e: string | null | undefined) => (e && e in EDITION_NAMES ? EDITION_NAMES[e as Edition] : 'TrueBatch');
