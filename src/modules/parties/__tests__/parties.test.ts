import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Firestore } from "firebase-admin/firestore";
import type { ExecutionContext } from "@/lib/context";
import { BankingError } from "@/lib/errors";
import { COMMAND_HANDLERS } from "@/lib/registry/command-handlers";
import { dispatchCommand } from "@/modules/governance/command-pipeline";
import { computeUnifiedClientExposure } from "../exposure-service";
import {
  buildOfficeSubtreeQuery,
  closeOfficeTx,
  createOfficeTx,
  isDescendantOffice,
  listOffices,
  seedDefaultOffices,
} from "../office-service";
import {
  assertActivePartyTx,
  assertVerifiedSupplierTx,
  createPartyTx,
  createSupplierTx,
  transitionPartyStatusTx,
  verifySupplierTx,
} from "../party-service";
import type { OfficeDoc, PartyDoc } from "../types";

interface WhereClause {
  field: string;
  op: "==" | ">=" | "<=";
  value: unknown;
}

class FakeDocRef {
  constructor(
    private readonly db: FakeFirestore,
    public readonly path: string,
    public readonly id: string
  ) {}

  collection(name: string): FakeCollectionRef {
    return new FakeCollectionRef(this.db, `${this.path}/${name}`);
  }

  async get(): Promise<FakeDocSnap> {
    return this.db.getDoc(this.path);
  }

  async set(
    data: Record<string, unknown>,
    opts?: { merge?: boolean }
  ): Promise<void> {
    this.db.setDoc(this.path, data, opts?.merge);
  }
}

class FakeDocSnap {
  constructor(
    public readonly ref: FakeDocRef,
    public readonly id: string,
    private readonly value: Record<string, unknown> | undefined
  ) {}

  get exists(): boolean {
    return this.value !== undefined;
  }

  data(): Record<string, unknown> | undefined {
    return this.value ? structuredClone(this.value) : undefined;
  }
}

class FakeQuery {
  constructor(
    private readonly db: FakeFirestore,
    public readonly path: string,
    private readonly clauses: WhereClause[] = [],
    private readonly limitCount?: number
  ) {}

  where(field: string, op: "==" | ">=" | "<=", value: unknown): FakeQuery {
    return new FakeQuery(
      this.db,
      this.path,
      [...this.clauses, { field, op, value }],
      this.limitCount
    );
  }

  limit(n: number): FakeQuery {
    return new FakeQuery(this.db, this.path, this.clauses, n);
  }

  async get(): Promise<{ docs: FakeDocSnap[]; empty: boolean }> {
    const prefix = `${this.path}/`;
    const docs: FakeDocSnap[] = [];
    for (const [k, v] of this.db.store.entries()) {
      if (!k.startsWith(prefix)) continue;
      const remainder = k.slice(prefix.length);
      if (remainder.includes("/")) continue;

      let matches = true;
      for (const clause of this.clauses) {
        const actual = v[clause.field];
        if (clause.op === "==" && actual !== clause.value) {
          matches = false;
          break;
        }
        if (
          clause.op === ">=" &&
          !(typeof actual === "string" && typeof clause.value === "string" && actual >= clause.value)
        ) {
          matches = false;
          break;
        }
        if (
          clause.op === "<=" &&
          !(typeof actual === "string" && typeof clause.value === "string" && actual <= clause.value)
        ) {
          matches = false;
          break;
        }
      }
      if (matches) {
        docs.push(new FakeDocSnap(new FakeDocRef(this.db, k, remainder), remainder, v));
      }
    }
    const limited =
      this.limitCount !== undefined ? docs.slice(0, this.limitCount) : docs;
    return { docs: limited, empty: limited.length === 0 };
  }
}

class FakeCollectionRef extends FakeQuery {
  constructor(
    private readonly dbRef: FakeFirestore,
    path: string
  ) {
    super(dbRef, path, []);
  }

  doc(id: string): FakeDocRef {
    return new FakeDocRef(this.dbRef, `${this.path}/${id}`, id);
  }
}

class FakeTransaction {
  private hasWritten = false;
  private readonly pendingWrites: Array<{
    path: string;
    data: Record<string, unknown>;
    merge?: boolean;
  }> = [];

  constructor(private readonly db: FakeFirestore) {}

  private assertReadBeforeWrite() {
    if (this.hasWritten) {
      throw new Error(
        "Firestore transactions require all reads to be executed before all writes."
      );
    }
  }

  async get(refOrQuery: FakeDocRef | FakeQuery): Promise<any> {
    this.assertReadBeforeWrite();
    if (refOrQuery instanceof FakeDocRef) {
      return this.db.getDoc(refOrQuery.path);
    }
    return refOrQuery.get();
  }

  async getAll(...refs: FakeDocRef[]): Promise<FakeDocSnap[]> {
    this.assertReadBeforeWrite();
    return refs.map((r) => this.db.getDoc(r.path));
  }

  set(
    ref: FakeDocRef,
    data: Record<string, unknown>,
    opts?: { merge?: boolean }
  ): this {
    this.hasWritten = true;
    this.pendingWrites.push({
      path: ref.path,
      data: structuredClone(data),
      merge: opts?.merge,
    });
    return this;
  }

  commitAll(): void {
    for (const w of this.pendingWrites) {
      this.db.setDoc(w.path, w.data, w.merge);
    }
  }
}

class FakeFirestore {
  public readonly store = new Map<string, Record<string, unknown>>();

  collection(name: string): FakeCollectionRef {
    return new FakeCollectionRef(this, name);
  }

  doc(path: string): FakeDocRef {
    const id = path.split("/").pop() ?? path;
    return new FakeDocRef(this, path, id);
  }

  getDoc(path: string): FakeDocSnap {
    const id = path.split("/").pop() ?? path;
    const val = this.store.get(path);
    return new FakeDocSnap(new FakeDocRef(this, path, id), id, val);
  }

  setDoc(
    path: string,
    data: Record<string, unknown>,
    merge?: boolean
  ): void {
    if (merge) {
      const existing = this.store.get(path) ?? {};
      this.store.set(path, { ...existing, ...structuredClone(data) });
    } else {
      this.store.set(path, structuredClone(data));
    }
  }

  async runTransaction<T>(fn: (tx: FakeTransaction) => Promise<T>): Promise<T> {
    const tx = new FakeTransaction(this);
    const result = await fn(tx);
    tx.commitAll();
    return result;
  }
}

function makeCtx(overrides: Partial<ExecutionContext> = {}): ExecutionContext {
  return {
    tenantId: "t_test",
    epochId: "ep_001",
    epochSeq: 1,
    businessDate: "2026-01-16",
    cobDate: "2026-01-15",
    dateEpoch: 2,
    dayStatus: "OPEN",
    allowNeutralComparisonMode: false,
    actorId: "maker_omar",
    role: "MAKER",
    officeId: "HO-001",
    requestId: "req_test_05",
    nowIso: "2026-01-16T10:00:00.000Z",
    ...overrides,
  };
}

function epochPath(ctx: ExecutionContext, col: string, docId: string): string {
  return `tenants/${ctx.tenantId}/epochs/${ctx.epochId}/${col}/${docId}`;
}

describe("Step 05 — Parties, Suppliers, Offices & Unified Exposure", () => {
  it("GV-05-01: Dot-encoded office hierarchy, prefix isolation (.1.2. vs .1.20.), opening date & root closure guards", async () => {
    const fakeDb = new FakeFirestore();
    const db = fakeDb as unknown as Firestore;
    const ctx = makeCtx();

    // Seed HO-001 directly via OFFICE:CREATE (root)
    const hoRes = await fakeDb.runTransaction(async (tx) => {
      const p = await createOfficeTx(
        tx as any,
        ctx,
        {
          officeId: "HO-001",
          name: "Head Office",
          parentOfficeId: null,
          openingDate: "2025-01-01",
          singleObligorLimitMinor: "50000000",
        },
        db
      );
      p.commit(tx as any);
      return p.office;
    });
    assert.equal(hoRes.numericId, 1);
    assert.equal(hoRes.hierarchy, ".1.");
    assert.equal(hoRes.depth, 0);

    // Operation 1: BR-002 under HO-001 -> .1.2.
    const br2 = await fakeDb.runTransaction(async (tx) => {
      const p = await createOfficeTx(
        tx as any,
        ctx,
        {
          officeId: "BR-002",
          name: "East Branch",
          parentOfficeId: "HO-001",
          openingDate: "2025-02-01",
          singleObligorLimitMinor: "15000000",
        },
        db
      );
      p.commit(tx as any);
      return p.office;
    });
    assert.equal(br2.numericId, 2);
    assert.equal(br2.hierarchy, ".1.2.");
    assert.equal(br2.depth, 1);

    // Operation 2: Advance sequence to 19; create BR-020 -> .1.20.
    fakeDb.setDoc(epochPath(ctx, "system_counters", "office_numeric_seq"), {
      value: 19,
    });
    const br20 = await fakeDb.runTransaction(async (tx) => {
      const p = await createOfficeTx(
        tx as any,
        ctx,
        {
          officeId: "BR-020",
          name: "North Branch 20",
          parentOfficeId: "HO-001",
          openingDate: "2025-02-01",
          singleObligorLimitMinor: "15000000",
        },
        db
      );
      p.commit(tx as any);
      return p.office;
    });
    assert.equal(br20.numericId, 20);
    assert.equal(br20.hierarchy, ".1.20.");
    assert.equal(br20.depth, 1);

    // Operation 3: Create SUB-005 under BR-002 -> .1.2.21.
    const sub5 = await fakeDb.runTransaction(async (tx) => {
      const p = await createOfficeTx(
        tx as any,
        ctx,
        {
          officeId: "SUB-005",
          name: "East Sub-Branch 5",
          parentOfficeId: "BR-002",
          openingDate: "2025-03-01",
          singleObligorLimitMinor: "5000000",
        },
        db
      );
      p.commit(tx as any);
      return p.office;
    });
    assert.equal(sub5.numericId, 21);
    assert.equal(sub5.hierarchy, ".1.2.21.");
    assert.equal(sub5.depth, 2);

    // Operation 4: Opening date before parent -> 422 OFFICE_OPENING_DATE_BEFORE_PARENT
    await assert.rejects(
      () =>
        fakeDb.runTransaction(async (tx) => {
          const p = await createOfficeTx(
            tx as any,
            ctx,
            {
              officeId: "SUB-BAD",
              name: "Invalid Early Branch",
              parentOfficeId: "BR-002",
              openingDate: "2025-01-15",
              singleObligorLimitMinor: "5000000",
            },
            db
          );
          p.commit(tx as any);
        }),
      (err: unknown) =>
        err instanceof BankingError &&
        err.code === "OFFICE_OPENING_DATE_BEFORE_PARENT" &&
        err.httpStatus === 422
    );

    // Operation 5: Close root office HO-001 -> 422 ROOT_OFFICE_IMMUTABLE
    await assert.rejects(
      () =>
        fakeDb.runTransaction(async (tx) => {
          const p = await closeOfficeTx(tx as any, ctx, "HO-001", db);
          p.commit(tx as any);
        }),
      (err: unknown) =>
        err instanceof BankingError &&
        err.code === "ROOT_OFFICE_IMMUTABLE" &&
        err.httpStatus === 422
    );

    // Prefix isolation assertions
    assert.equal(isDescendantOffice(".1.2.", ".1.2."), true);
    assert.equal(isDescendantOffice(".1.2.", ".1.2.21."), true);
    assert.equal(isDescendantOffice(".1.2.", ".1.20."), false);

    // Subtree query [".1.2.", ".1.2.\uf8ff"] returns exact set ["BR-002", "SUB-005"]
    const subtreeSnap = await buildOfficeSubtreeQuery(
      ctx,
      "offices",
      "hierarchy",
      ".1.2.",
      db
    ).get();
    const subtreeIds = subtreeSnap.docs
      .map((d) => (d.data() as OfficeDoc).officeId)
      .sort();
    assert.deepEqual(subtreeIds, ["BR-002", "SUB-005"]);
  });

  it("seedDefaultOffices idempotently seeds HO-001 (.1.) and BR_02 (.1.2.)", async () => {
    const fakeDb = new FakeFirestore();
    const db = fakeDb as unknown as Firestore;
    const ctx = makeCtx();

    const first = await seedDefaultOffices(ctx, db);
    assert.equal(first.seededCount, 2);
    assert.equal(first.existingCount, 0);
    assert.deepEqual(
      first.offices.map((o) => [o.officeId, o.hierarchy]),
      [
        ["HO-001", ".1."],
        ["BR_02", ".1.2."],
      ]
    );

    const second = await seedDefaultOffices(ctx, db);
    assert.equal(second.seededCount, 0);
    assert.equal(second.existingCount, 2);

    const listed = await listOffices(ctx, db);
    assert.equal(listed.length, 2);
  });

  it("GV-05-02: Client KYC lifecycle, active exposure closure guard, reactivation & terminal BLACKLISTED guard", async () => {
    const fakeDb = new FakeFirestore();
    const db = fakeDb as unknown as Firestore;
    const ctx = makeCtx();

    await seedDefaultOffices(ctx, db);

    // Step 1: PARTY:CREATE -> PENDING, version 1
    const created = await fakeDb.runTransaction(async (tx) => {
      const p = await createPartyTx(
        tx as any,
        ctx,
        {
          partyId: "PTY-CUST-101",
          officeId: "BR_02",
          partyType: "CUSTOMER",
          legalName: "Al-Noor Textiles",
          taxOrIdRef: "NID-101",
          activateImmediately: false,
        },
        db
      );
      p.commit(tx as any);
      return p.party;
    });
    assert.equal(created.kycStatus, "PENDING");
    assert.equal(created.version, 1);
    assert.equal(created.statusHistory.length, 1);

    // Step 2: PENDING -> ACTIVE
    const active = await fakeDb.runTransaction(async (tx) => {
      const p = await transitionPartyStatusTx(
        tx as any,
        ctx,
        {
          partyId: "PTY-CUST-101",
          targetStatus: "ACTIVE",
          reason: "KYC documents verified",
        },
        db
      );
      p.commit(tx as any);
      return p.party;
    });
    assert.equal(active.kycStatus, "ACTIVE");
    assert.equal(active.version, 2);

    // Step 3: ACTIVE -> ON_HOLD -> ACTIVE
    const held = await fakeDb.runTransaction(async (tx) => {
      const p = await transitionPartyStatusTx(
        tx as any,
        ctx,
        {
          partyId: "PTY-CUST-101",
          targetStatus: "ON_HOLD",
          reason: "Annual KYC refresh",
        },
        db
      );
      p.commit(tx as any);
      return p.party;
    });
    assert.equal(held.kycStatus, "ON_HOLD");
    assert.equal(held.version, 3);

    const cleared = await fakeDb.runTransaction(async (tx) => {
      const p = await transitionPartyStatusTx(
        tx as any,
        ctx,
        {
          partyId: "PTY-CUST-101",
          targetStatus: "ACTIVE",
          reason: "Refresh complete",
        },
        db
      );
      p.commit(tx as any);
      return p.party;
    });
    assert.equal(cleared.kycStatus, "ACTIVE");
    assert.equal(cleared.version, 4);

    // Step 4: Active Murabaha exposure blocks ACTIVE -> CLOSED
    fakeDb.setDoc(epochPath(ctx, "murabaha_contracts", "MRB-101"), {
      contractId: "MRB-101",
      partyId: "PTY-CUST-101",
      officeId: "BR_02",
      officeHierarchy: ".1.2.",
      status: "ACTIVE",
      outstandingPrincipalMinor: "500000",
      outstandingDeferredMarginMinor: "75000",
      outstandingTawidhMinor: "0",
    });

    await assert.rejects(
      () =>
        fakeDb.runTransaction(async (tx) => {
          const p = await transitionPartyStatusTx(
            tx as any,
            ctx,
            {
              partyId: "PTY-CUST-101",
              targetStatus: "CLOSED",
              reason: "Client requested closure",
            },
            db
          );
          p.commit(tx as any);
        }),
      (err: unknown) =>
        err instanceof BankingError &&
        err.code === "PARTY_HAS_ACTIVE_EXPOSURE" &&
        err.httpStatus === 422
    );

    // Verify state remained ACTIVE v4
    const afterFailedClose = fakeDb
      .getDoc(epochPath(ctx, "parties", "PTY-CUST-101"))
      .data() as unknown as PartyDoc;
    assert.equal(afterFailedClose.kycStatus, "ACTIVE");
    assert.equal(afterFailedClose.version, 4);

    // Step 5: Close Murabaha -> ACTIVE -> CLOSED -> ACTIVE
    fakeDb.setDoc(epochPath(ctx, "murabaha_contracts", "MRB-101"), {
      contractId: "MRB-101",
      partyId: "PTY-CUST-101",
      officeId: "BR_02",
      officeHierarchy: ".1.2.",
      status: "CLOSED",
      outstandingPrincipalMinor: "0",
      outstandingDeferredMarginMinor: "0",
      outstandingTawidhMinor: "0",
    });

    const closed = await fakeDb.runTransaction(async (tx) => {
      const p = await transitionPartyStatusTx(
        tx as any,
        ctx,
        {
          partyId: "PTY-CUST-101",
          targetStatus: "CLOSED",
          reason: "Zero exposure verified",
        },
        db
      );
      p.commit(tx as any);
      return p.party;
    });
    assert.equal(closed.kycStatus, "CLOSED");
    assert.equal(closed.version, 5);

    const reactivated = await fakeDb.runTransaction(async (tx) => {
      const p = await transitionPartyStatusTx(
        tx as any,
        ctx,
        {
          partyId: "PTY-CUST-101",
          targetStatus: "ACTIVE",
          reason: "Returning client re-onboarded",
        },
        db
      );
      p.commit(tx as any);
      return p.party;
    });
    assert.equal(reactivated.kycStatus, "ACTIVE");
    assert.equal(reactivated.version, 6);
    assert.equal(reactivated.statusHistory.length, 6);

    // Terminal BLACKLISTED rejects transition back to ACTIVE
    const blacklisted = await fakeDb.runTransaction(async (tx) => {
      const p = await transitionPartyStatusTx(
        tx as any,
        ctx,
        {
          partyId: "PTY-CUST-101",
          targetStatus: "BLACKLISTED",
          reason: "Sanctions list match",
        },
        db
      );
      p.commit(tx as any);
      return p.party;
    });
    assert.equal(blacklisted.kycStatus, "BLACKLISTED");

    await assert.rejects(
      () =>
        fakeDb.runTransaction(async (tx) => {
          const p = await transitionPartyStatusTx(
            tx as any,
            ctx,
            {
              partyId: "PTY-CUST-101",
              targetStatus: "ACTIVE",
              reason: "Attempt override",
            },
            db
          );
          p.commit(tx as any);
        }),
      (err: unknown) =>
        err instanceof BankingError &&
        err.code === "PARTY_BLACKLISTED_TERMINAL" &&
        err.httpStatus === 422
    );
  });

  it("GV-05-03: Supplier verification lifecycle, 4-eyes separation, procurement guard & terminal BLACKLISTED", async () => {
    const fakeDb = new FakeFirestore();
    const db = fakeDb as unknown as Firestore;
    const makerCtx = makeCtx({ actorId: "maker_omar", role: "MAKER" });
    const checkerCtx = makeCtx({ actorId: "checker_sarah", role: "CHECKER" });

    await seedDefaultOffices(makerCtx, db);

    // Step 1: SUPPLIER:CREATE -> PENDING + UNVERIFIED
    const sup = await fakeDb.runTransaction(async (tx) => {
      const p = await createSupplierTx(
        tx as any,
        makerCtx,
        {
          partyId: "PTY-SUP-201",
          officeId: "HO-001",
          legalName: "Crescent Wholesale",
          taxOrIdRef: "TAX-SUP-201",
          tradeLicenseRef: "TL-8841",
          settlementBankRef: "IBAN-9901",
          allowedCommodityCategories: ["ELECTRONICS", "AGRICULTURE"],
        },
        db
      );
      p.commit(tx as any);
      return p.party;
    });
    assert.equal(sup.kycStatus, "PENDING");
    assert.equal(sup.supplierProfile?.verificationStatus, "UNVERIFIED");

    // Step 2: Unverified procurement guard rejects with PARTY_NOT_ACTIVE
    await assert.rejects(
      () =>
        fakeDb.runTransaction((tx) =>
          assertVerifiedSupplierTx(tx as any, makerCtx, "PTY-SUP-201", db)
        ),
      (err: unknown) =>
        err instanceof BankingError && err.code === "PARTY_NOT_ACTIVE"
    );

    // Step 3: Self-verification by maker_omar throws SELF_APPROVAL_FORBIDDEN
    await assert.rejects(
      () =>
        fakeDb.runTransaction(async (tx) => {
          const p = await verifySupplierTx(
            tx as any,
            makerCtx,
            {
              partyId: "PTY-SUP-201",
              targetVerificationStatus: "VERIFIED",
              verificationNotes: "Self-check attempt",
            },
            db
          );
          p.commit(tx as any);
        }),
      (err: unknown) =>
        err instanceof BankingError &&
        err.code === "SELF_APPROVAL_FORBIDDEN" &&
        err.httpStatus === 422
    );

    // Step 4: Checker verifies -> ACTIVE + VERIFIED; assertVerifiedSupplierTx passes
    const verified = await fakeDb.runTransaction(async (tx) => {
      const p = await verifySupplierTx(
        tx as any,
        checkerCtx,
        {
          partyId: "PTY-SUP-201",
          targetVerificationStatus: "VERIFIED",
          verificationNotes: "License & IBAN validated",
        },
        db
      );
      p.commit(tx as any);
      return p.party;
    });
    assert.equal(verified.kycStatus, "ACTIVE");
    assert.equal(verified.supplierProfile?.verificationStatus, "VERIFIED");
    assert.equal(verified.supplierProfile?.verifiedByUserId, "checker_sarah");

    const checked = await fakeDb.runTransaction((tx) =>
      assertVerifiedSupplierTx(tx as any, checkerCtx, "PTY-SUP-201", db)
    );
    assert.equal(checked.partyId, "PTY-SUP-201");

    // Step 5: Suspend -> assertVerifiedSupplierTx throws SUPPLIER_NOT_VERIFIED
    await fakeDb.runTransaction(async (tx) => {
      const p = await verifySupplierTx(
        tx as any,
        checkerCtx,
        {
          partyId: "PTY-SUP-201",
          targetVerificationStatus: "SUSPENDED",
          verificationNotes: "Temporary compliance review",
        },
        db
      );
      p.commit(tx as any);
    });

    await assert.rejects(
      () =>
        fakeDb.runTransaction((tx) =>
          assertVerifiedSupplierTx(tx as any, checkerCtx, "PTY-SUP-201", db)
        ),
      (err: unknown) =>
        err instanceof BankingError && err.code === "SUPPLIER_NOT_VERIFIED"
    );

    // Step 6: Blacklist cascades to kycStatus and blocks subsequent verification
    const blk = await fakeDb.runTransaction(async (tx) => {
      const p = await verifySupplierTx(
        tx as any,
        checkerCtx,
        {
          partyId: "PTY-SUP-201",
          targetVerificationStatus: "BLACKLISTED",
          verificationNotes: "Fraudulent invoice detected",
        },
        db
      );
      p.commit(tx as any);
      return p.party;
    });
    assert.equal(blk.kycStatus, "BLACKLISTED");
    assert.equal(blk.supplierProfile?.verificationStatus, "BLACKLISTED");

    await assert.rejects(
      () =>
        fakeDb.runTransaction(async (tx) => {
          const p = await verifySupplierTx(
            tx as any,
            checkerCtx,
            {
              partyId: "PTY-SUP-201",
              targetVerificationStatus: "VERIFIED",
              verificationNotes: "Attempt undo blacklist",
            },
            db
          );
          p.commit(tx as any);
        }),
      (err: unknown) =>
        err instanceof BankingError &&
        err.code === "SUPPLIER_BLACKLISTED_TERMINAL" &&
        err.httpStatus === 422
    );
  });

  it("GV-05-04: Unified client credit exposure exact BigInt sum, limit boundary & empty collections 0n", async () => {
    const fakeDb = new FakeFirestore();
    const db = fakeDb as unknown as Firestore;
    const ctx = makeCtx();

    // Seed HO-001 + BR-002 with $15,000.00 (1,500,000 minor units) cap
    await fakeDb.runTransaction(async (tx) => {
      const p = await createOfficeTx(
        tx as any,
        ctx,
        {
          officeId: "HO-001",
          name: "Head Office",
          parentOfficeId: null,
          openingDate: "2025-01-01",
          singleObligorLimitMinor: "50000000",
        },
        db
      );
      p.commit(tx as any);
    });
    await fakeDb.runTransaction(async (tx) => {
      const p = await createOfficeTx(
        tx as any,
        ctx,
        {
          officeId: "BR-002",
          name: "East Branch",
          parentOfficeId: "HO-001",
          openingDate: "2025-01-01",
          singleObligorLimitMinor: "1500000", // $15,000.00
        },
        db
      );
      p.commit(tx as any);
    });

    await fakeDb.runTransaction(async (tx) => {
      const p = await createPartyTx(
        tx as any,
        ctx,
        {
          partyId: "PTY-CUST-301",
          officeId: "BR-002",
          partyType: "CUSTOMER",
          legalName: "Al-Baraka Agro",
          taxOrIdRef: "TAX-301",
          activateImmediately: true,
        },
        db
      );
      p.commit(tx as any);
    });

    // Initially empty collections gracefully return 0n
    const zeroExp = await computeUnifiedClientExposure(
      null,
      ctx,
      "PTY-CUST-301",
      { mode: "OFFICE_SUBTREE", officeId: "BR-002" },
      0n,
      false,
      db
    );
    assert.equal(zeroExp.totalActiveExposureMinor, 0n);
    assert.equal(zeroExp.effectiveLimitMinor, 1_500_000n);
    assert.equal(zeroExp.remainingHeadroomMinor, 1_500_000n);

    // Populate Murabaha MRB-001 + Salam SLM-001
    fakeDb.setDoc(epochPath(ctx, "murabaha_contracts", "MRB-001"), {
      contractId: "MRB-001",
      partyId: "PTY-CUST-301",
      officeId: "BR-002",
      officeHierarchy: ".1.2.",
      status: "ACTIVE",
      outstandingPrincipalMinor: "1000000",
      outstandingDeferredMarginMinor: "150000",
      outstandingTawidhMinor: "10000",
    });
    fakeDb.setDoc(epochPath(ctx, "salam_contracts", "SLM-001"), {
      contractId: "SLM-001",
      sellerPartyId: "PTY-CUST-301",
      officeId: "BR-002",
      officeHierarchy: ".1.2.",
      status: "ACTIVE",
      outstandingAdvanceMinor: "250000",
    });

    // Baseline check
    const baseExp = await fakeDb.runTransaction((tx) =>
      computeUnifiedClientExposure(
        tx as any,
        ctx,
        "PTY-CUST-301",
        { mode: "OFFICE_SUBTREE", officeId: "BR-002" },
        0n,
        false,
        db
      )
    );
    assert.equal(baseExp.murabahaPrincipalMinor, 1_000_000n);
    assert.equal(baseExp.murabahaDeferredMarginMinor, 150_000n);
    assert.equal(baseExp.tawidhReceivableMinor, 10_000n);
    assert.equal(baseExp.salamAdvanceMinor, 250_000n);
    assert.equal(baseExp.totalActiveExposureMinor, 1_410_000n);
    assert.equal(baseExp.effectiveLimitMinor, 1_500_000n);
    assert.equal(baseExp.remainingHeadroomMinor, 90_000n);
    assert.equal(baseExp.isLimitExceeded, false);

    // Case A: +100,000 -> 1,510,000 > 1,500,000 -> EXPOSURE_LIMIT_EXCEEDED
    await assert.rejects(
      () =>
        fakeDb.runTransaction((tx) =>
          computeUnifiedClientExposure(
            tx as any,
            ctx,
            "PTY-CUST-301",
            { mode: "OFFICE_SUBTREE", officeId: "BR-002" },
            100_000n,
            true,
            db
          )
        ),
      (err: unknown) =>
        err instanceof BankingError &&
        err.code === "EXPOSURE_LIMIT_EXCEEDED" &&
        err.httpStatus === 422
    );

    // Case B: +90,000 -> 1,500,000 === 1,500,000 -> passes with 0n headroom
    const exactBoundary = await fakeDb.runTransaction((tx) =>
      computeUnifiedClientExposure(
        tx as any,
        ctx,
        "PTY-CUST-301",
        { mode: "OFFICE_SUBTREE", officeId: "BR-002" },
        90_000n,
        true,
        db
      )
    );
    assert.equal(exactBoundary.projectedTotalExposureMinor, 1_500_000n);
    assert.equal(exactBoundary.remainingHeadroomMinor, 0n);
    assert.equal(exactBoundary.isLimitExceeded, false);
  });

  it("Command Pipeline Integration: registers & dispatches all 5 Step 05 commands with audit trail", async () => {
    for (const key of [
      "OFFICE:CREATE",
      "PARTY:CREATE",
      "PARTY:TRANSITION_STATUS",
      "SUPPLIER:CREATE",
      "SUPPLIER:VERIFY",
    ]) {
      assert.ok(COMMAND_HANDLERS[key], `Missing handler ${key}`);
      assert.equal(COMMAND_HANDLERS[key].kind, "TWO_PHASE");
    }

    const fakeDb = new FakeFirestore();
    const db = fakeDb as unknown as Firestore;
    const makerCtx = makeCtx({ actorId: "maker_omar", role: "MAKER" });
    const checkerCtx = makeCtx({ actorId: "checker_sarah", role: "CHECKER" });

    // Seed HO-001 via dispatchCommand OFFICE:CREATE
    const hoCmd = await dispatchCommand(
      makerCtx,
      "OFFICE:CREATE",
      {
        officeId: "HO-001",
        name: "Head Office",
        parentOfficeId: null,
        openingDate: "2025-01-01",
        singleObligorLimitMinor: "50000000",
      },
      { idempotencyKey: "IDEM-OFF-HO" },
      { db }
    );
    assert.equal(hoCmd.status, "PROCESSED");

    // Create customer via PARTY:CREATE
    const custCmd = await dispatchCommand(
      makerCtx,
      "PARTY:CREATE",
      {
        partyId: "CUST-001",
        officeId: "HO-001",
        partyType: "CUSTOMER",
        legalName: "Al-Falah Trading",
        taxOrIdRef: "TAX-001",
      },
      { idempotencyKey: "IDEM-PTY-1" },
      { db }
    );
    assert.equal(custCmd.status, "PROCESSED");

    // Activate via PARTY:TRANSITION_STATUS
    const actCmd = await dispatchCommand(
      makerCtx,
      "PARTY:TRANSITION_STATUS",
      {
        partyId: "CUST-001",
        targetStatus: "ACTIVE",
        reason: "KYC approved",
      },
      { idempotencyKey: "IDEM-PTY-ACT" },
      { db }
    );
    assert.equal(actCmd.status, "PROCESSED");

    // assertActivePartyTx works with default allowedTypes (3 args)
    const activeParty = await fakeDb.runTransaction((tx) =>
      assertActivePartyTx(tx as any, makerCtx, "CUST-001", undefined, db)
    );
    assert.equal(activeParty.kycStatus, "ACTIVE");

    // Create + verify supplier across maker & checker
    await dispatchCommand(
      makerCtx,
      "SUPPLIER:CREATE",
      {
        partyId: "SUP-001",
        officeId: "HO-001",
        legalName: "Crescent Supply",
        taxOrIdRef: "TAX-SUP-1",
        tradeLicenseRef: "TL-001",
        settlementBankRef: "IBAN-001",
        allowedCommodityCategories: ["ELECTRONICS"],
      },
      { idempotencyKey: "IDEM-SUP-1" },
      { db }
    );

    const verCmd = await dispatchCommand(
      checkerCtx,
      "SUPPLIER:VERIFY",
      {
        partyId: "SUP-001",
        targetVerificationStatus: "VERIFIED",
        verificationNotes: "Verified by checker",
      },
      { idempotencyKey: "IDEM-SUP-VER" },
      { db }
    );
    assert.equal(verCmd.status, "PROCESSED");
  });
});
