import { describe, it, expect, vi } from 'vitest';
import {
  CapabilityService,
  ROLE_CAPABILITY_MAP,
  KNOWN_ROLES,
  isValidUuid,
  isKnownCapability,
} from '../../src/services/capability.service.ts';

describe('CapabilityService Unit Tests (T024 - US2)', () => {
  const validUserId = 'a0000000-0000-4000-8000-000000000001';
  const otherUserId = 'b0000000-0000-4000-8000-000000000002';

  describe('Static & Mapping Invariants', () => {
    it('defines immutable role capability mapping with Object.freeze', () => {
      expect(Object.isFrozen(ROLE_CAPABILITY_MAP)).toBe(true);
      expect(Object.isFrozen(ROLE_CAPABILITY_MAP.SYSTEM_MAINTAINER)).toBe(true);
      expect(Object.isFrozen(ROLE_CAPABILITY_MAP.ADMINISTRATOR)).toBe(true);
      expect(Object.isFrozen(ROLE_CAPABILITY_MAP.READ_ONLY)).toBe(true);
      expect(Object.isFrozen(ROLE_CAPABILITY_MAP.ASSET_CUSTODIAN)).toBe(true);

      // Attempting mutation must fail in strict mode or have no effect
      expect(() => {
        // @ts-expect-error mutating frozen object
        ROLE_CAPABILITY_MAP.SYSTEM_MAINTAINER = ['system:all'];
      }).toThrow();
    });

    it('maps SYSTEM_MAINTAINER to system:maintain', () => {
      expect(ROLE_CAPABILITY_MAP.SYSTEM_MAINTAINER).toEqual(['system:maintain']);
      expect(ROLE_CAPABILITY_MAP.SYSTEM_MAINTAINER).not.toContain('acquisition:create');
      expect(ROLE_CAPABILITY_MAP.SYSTEM_MAINTAINER).not.toContain('acquisition:view');
      expect(ROLE_CAPABILITY_MAP.SYSTEM_MAINTAINER).not.toContain('evidence:view');
      expect(ROLE_CAPABILITY_MAP.SYSTEM_MAINTAINER).not.toContain('evidence:create');
      expect(ROLE_CAPABILITY_MAP.SYSTEM_MAINTAINER).not.toContain('evidence:correct');
    });

    it('maps ADMINISTRATOR to system:maintain, asset:view, asset:correct, asset:search, acquisition:view, evidence:view, evidence:correct, reference:maintain, assignment:correct, loan:correct, repair:correct, and verification:correct without wildcards or registration capabilities', () => {
      expect(ROLE_CAPABILITY_MAP.ADMINISTRATOR).toEqual([
        'system:maintain',
        'asset:view',
        'asset:correct',
        'asset:search',
        'acquisition:view',
        'evidence:view',
        'evidence:correct',
        'reference:maintain',
        'assignment:correct',
        'loan:correct',
        'repair:correct',
        'verification:correct',
        'retirement:correct',
        'material:view',
        'material-request:view',
        'stocktake:correct',
      ]);
      // T4 (#25, D3): reference:maintain is granted to ADMINISTRATOR only.
      for (const role of ['SYSTEM_MAINTAINER', 'READ_ONLY', 'ASSET_CUSTODIAN']) {
        expect(ROLE_CAPABILITY_MAP[role]).not.toContain('reference:maintain');
      }
      expect(ROLE_CAPABILITY_MAP.ADMINISTRATOR).not.toContain('*');
      expect(ROLE_CAPABILITY_MAP.ADMINISTRATOR).not.toContain('asset:register');
      expect(ROLE_CAPABILITY_MAP.ADMINISTRATOR).not.toContain('asset:duplicate-check');
      expect(ROLE_CAPABILITY_MAP.ADMINISTRATOR).not.toContain('acquisition:create');
      expect(ROLE_CAPABILITY_MAP.ADMINISTRATOR).not.toContain('evidence:create');
    });

    it('maps READ_ONLY to asset:view, asset:search, acquisition:view, and evidence:view (no mutation or duplicate-check grants)', () => {
      expect(ROLE_CAPABILITY_MAP.READ_ONLY).toEqual([
        'asset:view',
        'asset:search',
        'acquisition:view',
        'evidence:view',
        'material:view',
      ]);
      expect(ROLE_CAPABILITY_MAP.READ_ONLY).not.toContain('asset:correct');
      expect(ROLE_CAPABILITY_MAP.READ_ONLY).not.toContain('asset:register');
      expect(ROLE_CAPABILITY_MAP.READ_ONLY).not.toContain('acquisition:create');
      expect(ROLE_CAPABILITY_MAP.READ_ONLY).not.toContain('evidence:create');
      expect(ROLE_CAPABILITY_MAP.READ_ONLY).not.toContain('evidence:correct');
    });

    it('maps ASSET_CUSTODIAN to asset:view, asset:duplicate-check, asset:register, asset:bulk-register, asset:correct, asset:search, acquisition:create, acquisition:view, evidence:view, evidence:create, evidence:correct, assignment:reassign, assignment:correct, loan:record, loan:correct, repair:record, repair:correct, verification:record, verification:manage, verification:correct, retirement:record, and retirement:correct', () => {
      expect(ROLE_CAPABILITY_MAP.ASSET_CUSTODIAN).toEqual([
        'asset:view',
        'asset:duplicate-check',
        'asset:register',
        'asset:bulk-register',
        'asset:correct',
        'asset:search',
        'acquisition:create',
        'acquisition:view',
        'evidence:view',
        'evidence:create',
        'evidence:correct',
        'assignment:reassign',
        'assignment:correct',
        'loan:record',
        'loan:correct',
        'repair:record',
        'repair:correct',
        'verification:record',
        'verification:manage',
        'verification:correct',
        'retirement:record',
        'retirement:correct',
      ]);
      // #98 Q2: only an Asset Custodian records a Repair Start.
      for (const role of ['SYSTEM_MAINTAINER', 'ADMINISTRATOR', 'READ_ONLY']) {
        expect(ROLE_CAPABILITY_MAP[role]).not.toContain('repair:record');
      }
      // #74 Q12: only an Asset Custodian starts a Loan.
      for (const role of ['SYSTEM_MAINTAINER', 'ADMINISTRATOR', 'READ_ONLY']) {
        expect(ROLE_CAPABILITY_MAP[role]).not.toContain('loan:record');
      }
      // #50 Q3: only an Asset Custodian records Initial Assignments and Reassignments.
      for (const role of ['SYSTEM_MAINTAINER', 'ADMINISTRATOR', 'READ_ONLY']) {
        expect(ROLE_CAPABILITY_MAP[role]).not.toContain('assignment:reassign');
      }
      // #50 Q3: an Assignment Correction is for the Asset Custodian and the Administrator.
      for (const role of ['SYSTEM_MAINTAINER', 'READ_ONLY']) {
        expect(ROLE_CAPABILITY_MAP[role]).not.toContain('assignment:correct');
      }
      // #74 Q12: a Loan Correction is for the Asset Custodian and the Administrator.
      for (const role of ['SYSTEM_MAINTAINER', 'READ_ONLY']) {
        expect(ROLE_CAPABILITY_MAP[role]).not.toContain('loan:correct');
      }
      // #98 Q2: a Repair Correction is for the Asset Custodian and the Administrator.
      for (const role of ['SYSTEM_MAINTAINER', 'READ_ONLY']) {
        expect(ROLE_CAPABILITY_MAP[role]).not.toContain('repair:correct');
      }
    });

    // F006-T1 (#125 Q1): Verification Staff check Assets; the Asset Custodian also manages Verification Rounds.
    // F014-T1 (#392 Q15): they also count Stock Materials and read them.
    it('maps VERIFICATION_STAFF to asset:view, asset:search, verification:record, material:view and stocktake:record, and gives verification:manage to the Asset Custodian alone', () => {
      expect(KNOWN_ROLES).toContain('VERIFICATION_STAFF');
      expect(Object.isFrozen(ROLE_CAPABILITY_MAP.VERIFICATION_STAFF)).toBe(true);
      expect(ROLE_CAPABILITY_MAP.VERIFICATION_STAFF).toEqual(['asset:view', 'asset:search', 'verification:record', 'material:view', 'stocktake:record']);
      expect(ROLE_CAPABILITY_MAP.ASSET_CUSTODIAN).toContain('verification:record');
      expect(ROLE_CAPABILITY_MAP.ASSET_CUSTODIAN).toContain('verification:manage');
      for (const role of ['SYSTEM_MAINTAINER', 'ADMINISTRATOR', 'READ_ONLY']) {
        expect(ROLE_CAPABILITY_MAP[role]).not.toContain('verification:record');
      }
      for (const role of ['SYSTEM_MAINTAINER', 'ADMINISTRATOR', 'READ_ONLY', 'VERIFICATION_STAFF']) {
        expect(ROLE_CAPABILITY_MAP[role]).not.toContain('verification:manage');
      }
      expect(isKnownCapability('verification:record')).toBe(true);
      expect(isKnownCapability('verification:manage')).toBe(true);
    });

    // F006-T4 (#125 Q1): a Verification Correction is for the Asset Custodian and the Administrator.
    it('gives verification:correct to the Asset Custodian and the Administrator alone', () => {
      for (const role of ['ASSET_CUSTODIAN', 'ADMINISTRATOR']) {
        expect(ROLE_CAPABILITY_MAP[role]).toContain('verification:correct');
      }
      for (const role of ['SYSTEM_MAINTAINER', 'READ_ONLY', 'VERIFICATION_STAFF']) {
        expect(ROLE_CAPABILITY_MAP[role]).not.toContain('verification:correct');
      }
      expect(isKnownCapability('verification:correct')).toBe(true);
    });

    // F007-T1 (#154 Q6): only an Asset Custodian records a Retirement.
    it('gives retirement:record to the Asset Custodian alone', () => {
      expect(ROLE_CAPABILITY_MAP.ASSET_CUSTODIAN).toContain('retirement:record');
      for (const role of ['SYSTEM_MAINTAINER', 'ADMINISTRATOR', 'READ_ONLY', 'VERIFICATION_STAFF']) {
        expect(ROLE_CAPABILITY_MAP[role]).not.toContain('retirement:record');
      }
      expect(isKnownCapability('retirement:record')).toBe(true);
    });

    // F007-T5 (#154 Q6): a Retirement Correction is for the Asset Custodian and the Administrator.
    it('gives retirement:correct to the Asset Custodian and the Administrator alone', () => {
      for (const role of ['ASSET_CUSTODIAN', 'ADMINISTRATOR']) {
        expect(ROLE_CAPABILITY_MAP[role]).toContain('retirement:correct');
      }
      for (const role of ['SYSTEM_MAINTAINER', 'READ_ONLY', 'VERIFICATION_STAFF']) {
        expect(ROLE_CAPABILITY_MAP[role]).not.toContain('retirement:correct');
      }
      expect(isKnownCapability('retirement:correct')).toBe(true);
    });

    // F008-T1 (#175 Q1): the Supply Officer keeps the Stock Material catalog; the Administrator, the Read-only User and,
    // from F014-T1 (#392 Q15), Verification Staff view it.
    it('gives material:view to the Supply Officer, the Administrator, the Read-only User and Verification Staff, and material:manage to the Supply Officer alone', () => {
      expect(KNOWN_ROLES).toContain('SUPPLY_OFFICER');
      expect(Object.isFrozen(ROLE_CAPABILITY_MAP.SUPPLY_OFFICER)).toBe(true);
      expect(ROLE_CAPABILITY_MAP.SUPPLY_OFFICER).toEqual([
        'material:view',
        'material:manage',
        'material-request:view',
        'material-request:decide',
        'material-issue:record',
        'stocktake:record',
        'stocktake:manage',
        'stocktake:correct',
      ]);
      for (const role of ['ADMINISTRATOR', 'READ_ONLY', 'VERIFICATION_STAFF']) {
        expect(ROLE_CAPABILITY_MAP[role]).toContain('material:view');
        expect(ROLE_CAPABILITY_MAP[role]).not.toContain('material:manage');
      }
      for (const role of ['ASSET_CUSTODIAN', 'SYSTEM_MAINTAINER']) {
        expect(ROLE_CAPABILITY_MAP[role]).not.toContain('material:view');
        expect(ROLE_CAPABILITY_MAP[role]).not.toContain('material:manage');
      }
      expect(isKnownCapability('material:view')).toBe(true);
      expect(isKnownCapability('material:manage')).toBe(true);
    });

    // F014-T1 (#392 Q15): who counts, who runs a Stocktake Round, and who voids a count, Reopens or voids a Round.
    it('gives stocktake:record to Verification Staff and the Supply Officer, stocktake:manage to the Supply Officer, and stocktake:correct to the Supply Officer and the Administrator', () => {
      const holdersOf = (capability: string) => KNOWN_ROLES.filter((role) => ROLE_CAPABILITY_MAP[role].includes(capability));
      expect(holdersOf('stocktake:record')).toEqual(['VERIFICATION_STAFF', 'SUPPLY_OFFICER']);
      expect(holdersOf('stocktake:manage')).toEqual(['SUPPLY_OFFICER']);
      expect(holdersOf('stocktake:correct')).toEqual(['ADMINISTRATOR', 'SUPPLY_OFFICER']);
      for (const capability of ['stocktake:record', 'stocktake:manage', 'stocktake:correct']) {
        expect(isKnownCapability(capability)).toBe(true);
      }
    });

    // F009-T4 (#202 Q1): the Requester asks for materials; no other role gains it, and the Requester gains nothing else.
    it('gives material-request:create to the Requester alone, and the Requester nothing else', () => {
      expect(KNOWN_ROLES).toContain('REQUESTER');
      expect(Object.isFrozen(ROLE_CAPABILITY_MAP.REQUESTER)).toBe(true);
      expect(ROLE_CAPABILITY_MAP.REQUESTER).toEqual(['material-request:create']);
      for (const role of ['SYSTEM_MAINTAINER', 'ADMINISTRATOR', 'READ_ONLY', 'ASSET_CUSTODIAN', 'VERIFICATION_STAFF', 'SUPPLY_OFFICER']) {
        expect(ROLE_CAPABILITY_MAP[role]).not.toContain('material-request:create');
      }
      expect(isKnownCapability('material-request:create')).toBe(true);
    });

    // F009-T6 (#202 Q4): the Supply Officer and the Administrator see every Material Request, read-only; no other role
    // gains it, the Read-only User and the Requester included.
    it('gives material-request:view to the Supply Officer and the Administrator alone', () => {
      for (const role of ['SUPPLY_OFFICER', 'ADMINISTRATOR']) {
        expect(ROLE_CAPABILITY_MAP[role]).toContain('material-request:view');
        expect(ROLE_CAPABILITY_MAP[role]).not.toContain('material-request:create');
      }
      for (const role of ['SYSTEM_MAINTAINER', 'READ_ONLY', 'ASSET_CUSTODIAN', 'VERIFICATION_STAFF', 'REQUESTER']) {
        expect(ROLE_CAPABILITY_MAP[role]).not.toContain('material-request:view');
      }
      expect(isKnownCapability('material-request:view')).toBe(true);
    });

    // F011-T1 (#270 Q2, P8): only the Supply Officer decides a Requested Item; the Administrator reads Decisions through
    // material-request:view, and no role is added.
    it('gives material-request:decide to the Supply Officer alone', () => {
      expect(ROLE_CAPABILITY_MAP.SUPPLY_OFFICER).toContain('material-request:decide');
      for (const role of ['SYSTEM_MAINTAINER', 'ADMINISTRATOR', 'READ_ONLY', 'ASSET_CUSTODIAN', 'VERIFICATION_STAFF', 'REQUESTER']) {
        expect(ROLE_CAPABILITY_MAP[role]).not.toContain('material-request:decide');
      }
      expect(isKnownCapability('material-request:decide')).toBe(true);
    });

    // F012-T1 (#304 Q5, P9): only the Supply Officer records a Material Issue; the Administrator reads one through
    // material-request:view, and no role is added.
    it('gives material-issue:record to the Supply Officer alone', () => {
      expect(ROLE_CAPABILITY_MAP.SUPPLY_OFFICER).toContain('material-issue:record');
      for (const role of ['SYSTEM_MAINTAINER', 'ADMINISTRATOR', 'READ_ONLY', 'ASSET_CUSTODIAN', 'VERIFICATION_STAFF', 'REQUESTER']) {
        expect(ROLE_CAPABILITY_MAP[role]).not.toContain('material-issue:record');
      }
      expect(isKnownCapability('material-issue:record')).toBe(true);
    });

    it('validates UUIDs correctly with isValidUuid', () => {
      expect(isValidUuid(validUserId)).toBe(true);
      expect(isValidUuid('not-a-uuid')).toBe(false);
      expect(isValidUuid('')).toBe(false);
      expect(isValidUuid(null)).toBe(false);
      expect(isValidUuid(undefined)).toBe(false);
      expect(isValidUuid(12345)).toBe(false);
      expect(isValidUuid('12345678-1234-1234-1234-123456789012')).toBe(true);
    });

    it('validates known capabilities with isKnownCapability', () => {
      expect(isKnownCapability('system:maintain')).toBe(true);
      expect(isKnownCapability('asset:view')).toBe(true);
      expect(isKnownCapability('asset:duplicate-check')).toBe(true);
      expect(isKnownCapability('asset:register')).toBe(true);
      expect(isKnownCapability('asset:bulk-register')).toBe(true);
      expect(isKnownCapability('asset:correct')).toBe(true);
      expect(isKnownCapability('asset:search')).toBe(true);
      expect(isKnownCapability('acquisition:create')).toBe(true);
      expect(isKnownCapability('acquisition:view')).toBe(true);
      expect(isKnownCapability('evidence:view')).toBe(true);
      expect(isKnownCapability('evidence:create')).toBe(true);
      expect(isKnownCapability('evidence:correct')).toBe(true);
      expect(isKnownCapability('assignment:reassign')).toBe(true);
      expect(isKnownCapability('assignment:correct')).toBe(true);
      expect(isKnownCapability('loan:record')).toBe(true);
      expect(isKnownCapability('loan:correct')).toBe(true);
      expect(isKnownCapability('repair:record')).toBe(true);
      expect(isKnownCapability('repair:correct')).toBe(true);
      expect(isKnownCapability('unknown:capability')).toBe(false);
      expect(isKnownCapability('*')).toBe(false);
      expect(isKnownCapability('')).toBe(false);
      expect(isKnownCapability(null)).toBe(false);
      expect(isKnownCapability(undefined)).toBe(false);
    });
  });

  describe('hasCapability Evaluation via pg mock interface', () => {
    it('Case 1: grants system:maintain for user with SYSTEM_MAINTAINER role', async () => {
      const mockDb = {
        query: vi.fn().mockResolvedValue({
          rows: [{ user_id: validUserId, is_active: true, role_id: 'SYSTEM_MAINTAINER' }],
        }),
      };

      const service = new CapabilityService({ db: mockDb });
      const hasCap = await service.hasCapability(validUserId, 'system:maintain');

      expect(hasCap).toBe(true);
      expect(mockDb.query).toHaveBeenCalledTimes(1);
      expect(mockDb.query).toHaveBeenCalledWith(
        expect.stringContaining('SELECT users.id AS user_id'),
        [validUserId]
      );
    });

    it('grants system:maintain for user with ADMINISTRATOR role', async () => {
      const mockDb = {
        query: vi.fn().mockResolvedValue({
          rows: [{ user_id: validUserId, is_active: true, role_id: 'ADMINISTRATOR' }],
        }),
      };

      const service = new CapabilityService(mockDb);
      const hasCap = await service.hasCapability(validUserId, 'system:maintain');

      expect(hasCap).toBe(true);
    });

    it('Case 2: denies user without role assignments', async () => {
      const mockDb = {
        query: vi.fn().mockResolvedValue({
          rows: [{ user_id: validUserId, is_active: true, role_id: null }],
        }),
      };

      const service = new CapabilityService({ db: mockDb });
      const hasCap = await service.hasCapability(validUserId, 'system:maintain');

      expect(hasCap).toBe(false);
    });

    it('Case 3: denies user with READ_ONLY role', async () => {
      const mockDb = {
        query: vi.fn().mockResolvedValue({
          rows: [{ user_id: validUserId, is_active: true, role_id: 'READ_ONLY' }],
        }),
      };

      const service = new CapabilityService({ db: mockDb });
      const hasCap = await service.hasCapability(validUserId, 'system:maintain');

      expect(hasCap).toBe(false);
    });

    it('Case 4: denies user with unknown role identifier', async () => {
      const mockDb = {
        query: vi.fn().mockResolvedValue({
          rows: [{ user_id: validUserId, is_active: true, role_id: 'UNKNOWN_CUSTOM_ROLE' }],
        }),
      };

      const service = new CapabilityService({ db: mockDb });
      const hasCap = await service.hasCapability(validUserId, 'system:maintain');

      expect(hasCap).toBe(false);
    });

    it('Case 5: denies unknown capabilities even for SYSTEM_MAINTAINER', async () => {
      const mockDb = {
        query: vi.fn().mockResolvedValue({
          rows: [{ user_id: validUserId, is_active: true, role_id: 'SYSTEM_MAINTAINER' }],
        }),
      };

      const service = new CapabilityService({ db: mockDb });
      const hasCap = await service.hasCapability(validUserId, 'unknown:capability');

      expect(hasCap).toBe(false);
      // Fails fast before querying the database for invalid capability
      expect(mockDb.query).not.toHaveBeenCalled();
    });

    it('Case 6: denies disabled user even if they possess SYSTEM_MAINTAINER', async () => {
      const mockDb = {
        query: vi.fn().mockResolvedValue({
          rows: [{ user_id: validUserId, is_active: false, role_id: 'SYSTEM_MAINTAINER' }],
        }),
      };

      const service = new CapabilityService({ db: mockDb });
      const hasCap = await service.hasCapability(validUserId, 'system:maintain');

      expect(hasCap).toBe(false);
      const roles = await service.getUserRoles(validUserId);
      expect(roles).toEqual([]);
      const caps = await service.getCapabilities(validUserId);
      expect(caps).toEqual([]);
    });

    it('Case 7: denies nonexistent user', async () => {
      const mockDb = {
        query: vi.fn().mockResolvedValue({
          rows: [],
        }),
      };

      const service = new CapabilityService({ db: mockDb });
      const hasCap = await service.hasCapability(validUserId, 'system:maintain');

      expect(hasCap).toBe(false);
      const roles = await service.getUserRoles(validUserId);
      expect(roles).toEqual([]);
    });

    it('Case 8: denies missing or malformed user IDs without querying database', async () => {
      const mockDb = {
        query: vi.fn(),
      };

      const service = new CapabilityService({ db: mockDb });

      expect(await service.hasCapability('', 'system:maintain')).toBe(false);
      // @ts-expect-error testing invalid type
      expect(await service.hasCapability(null, 'system:maintain')).toBe(false);
      // @ts-expect-error testing invalid type
      expect(await service.hasCapability(undefined, 'system:maintain')).toBe(false);
      expect(await service.hasCapability('not-a-uuid', 'system:maintain')).toBe(false);
      expect(await service.hasCapability('12345', 'system:maintain')).toBe(false);
      expect(await service.hasCapability("'; DROP TABLE users; --", 'system:maintain')).toBe(false);

      expect(mockDb.query).not.toHaveBeenCalled();
    });

    it('Case 11: database query failure fails closed and never produces a grant', async () => {
      const mockDb = {
        query: vi.fn().mockRejectedValue(new Error('Connection lost')),
      };

      const service = new CapabilityService({ db: mockDb });
      const hasCap = await service.hasCapability(validUserId, 'system:maintain');

      expect(hasCap).toBe(false);
      const roles = await service.getUserRoles(validUserId);
      expect(roles).toEqual([]);
      const caps = await service.getCapabilities(validUserId);
      expect(caps).toEqual([]);
    });

    it('fails closed when database client is not configured', async () => {
      const service = new CapabilityService();
      expect(await service.hasCapability(validUserId, 'system:maintain')).toBe(false);
      expect(await service.getUserRoles(validUserId)).toEqual([]);
      expect(await service.getCapabilities(validUserId)).toEqual([]);
    });

    it('Case 12: evaluates multiple assigned roles correctly (union of capabilities)', async () => {
      const mockDb = {
        query: vi.fn().mockResolvedValue({
          rows: [
            { user_id: validUserId, is_active: true, role_id: 'READ_ONLY' },
            { user_id: validUserId, is_active: true, role_id: 'SYSTEM_MAINTAINER' },
          ],
        }),
      };

      const service = new CapabilityService({ db: mockDb });
      expect(await service.hasCapability(validUserId, 'system:maintain')).toBe(true);

      const roles = await service.getUserRoles(validUserId);
      expect(roles).toEqual(['READ_ONLY', 'SYSTEM_MAINTAINER']);

      const caps = await service.getCapabilities(validUserId);
      expect(caps.sort()).toEqual(
        ['asset:search', 'asset:view', 'system:maintain', 'acquisition:view', 'evidence:view', 'material:view'].sort()
      );
    });

    it('Case 13: externally injected database clients remain externally owned', async () => {
      const endSpy = vi.fn();
      const mockDb = {
        query: vi.fn().mockResolvedValue({
          rows: [{ user_id: validUserId, is_active: true, role_id: 'SYSTEM_MAINTAINER' }],
        }),
        end: endSpy,
      };

      const service = new CapabilityService({ db: mockDb });
      await service.hasCapability(validUserId, 'system:maintain');

      expect(endSpy).not.toHaveBeenCalled();
    });

    it('Case 14: no capability state is cached in service instances', async () => {
      let callCount = 0;
      const mockDb = {
        query: vi.fn().mockImplementation(() => {
          callCount++;
          if (callCount === 1) {
            // First call: has SYSTEM_MAINTAINER
            return Promise.resolve({
              rows: [{ user_id: validUserId, is_active: true, role_id: 'SYSTEM_MAINTAINER' }],
            });
          } else {
            // Second call: role revoked in DB
            return Promise.resolve({
              rows: [{ user_id: validUserId, is_active: true, role_id: null }],
            });
          }
        }),
      };

      const service = new CapabilityService({ db: mockDb });

      // First evaluation: granted
      expect(await service.hasCapability(validUserId, 'system:maintain')).toBe(true);

      // Second evaluation: immediately reflects DB mutation without restarting service
      expect(await service.hasCapability(validUserId, 'system:maintain')).toBe(false);

      expect(mockDb.query).toHaveBeenCalledTimes(2);
    });
  });

  describe('hasCapability Evaluation via Kysely mock interface', () => {
    it('executes query builder correctly using Kysely interface', async () => {
      const mockExecute = vi.fn().mockResolvedValue([
        { user_id: validUserId, is_active: true, role_id: 'SYSTEM_MAINTAINER' },
      ]);
      const mockWhere = vi.fn().mockReturnValue({ execute: mockExecute });
      const mockSelect = vi.fn().mockReturnValue({ where: mockWhere });
      const mockLeftJoin2 = vi.fn().mockReturnValue({ select: mockSelect });
      const mockLeftJoin1 = vi.fn().mockReturnValue({ leftJoin: mockLeftJoin2 });
      const mockSelectFrom = vi.fn().mockReturnValue({ leftJoin: mockLeftJoin1 });

      const mockKysely = {
        selectFrom: mockSelectFrom,
      };

      const service = new CapabilityService({ db: mockKysely });
      const hasCap = await service.hasCapability(validUserId, 'system:maintain');

      expect(hasCap).toBe(true);
      expect(mockSelectFrom).toHaveBeenCalledWith('users');
      expect(mockLeftJoin1).toHaveBeenCalledWith(
        'user_roles',
        'users.id',
        'user_roles.user_id'
      );
      expect(mockLeftJoin2).toHaveBeenCalledWith(
        'roles',
        'user_roles.role_id',
        'roles.id'
      );
      expect(mockSelect).toHaveBeenCalledWith([
        'users.id as user_id',
        'users.is_active as is_active',
        'roles.id as role_id',
      ]);
      expect(mockWhere).toHaveBeenCalledWith('users.id', '=', validUserId);
      expect(mockExecute).toHaveBeenCalledTimes(1);
    });

    it('fails closed when Kysely execute throws an error', async () => {
      const mockKysely = {
        selectFrom: vi.fn().mockReturnValue({
          leftJoin: vi.fn().mockReturnValue({
            leftJoin: vi.fn().mockReturnValue({
              select: vi.fn().mockReturnValue({
                where: vi.fn().mockReturnValue({
                  execute: vi.fn().mockRejectedValue(new Error('Kysely DB failure')),
                }),
              }),
            }),
          }),
        }),
      };

      const service = new CapabilityService({ db: mockKysely });
      expect(await service.hasCapability(validUserId, 'system:maintain')).toBe(false);
      expect(await service.getUserRoles(validUserId)).toEqual([]);
    });
  });
});
