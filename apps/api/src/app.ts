import Fastify, {
  type FastifyInstance,
  type FastifyServerOptions,
} from 'fastify';
import pg from 'pg';
import { validatePublicAppOrigin, type Config } from './config/env.ts';
import { getLoggerOptions, type AppLoggerOptions } from './plugins/logger.ts';
import { errorHandler, errorHandlerPlugin } from './plugins/error-handler.ts';
import {
  csrfPlugin,
  type CsrfPluginOptions,
} from './plugins/csrf.ts';
import { authPlugin, type AuthPluginOptions } from './plugins/auth.ts';
import { authRoutes } from './routes/auth.routes.ts';
import { systemRoutes } from './routes/system.routes.ts';
import { healthRoutes } from './routes/health.routes.ts';
import { assetRoutes } from './routes/asset.routes.ts';
import { assignmentRoutes } from './routes/assignment.routes.ts';
import { loanRoutes } from './routes/loan.routes.ts';
import { repairRoutes } from './routes/repair.routes.ts';
import { verificationRoutes } from './routes/verification.routes.ts';
import { retirementRoutes } from './routes/retirement.routes.ts';
import { acquisitionRoutes } from './routes/acquisition.routes.ts';
import { evidenceRoutes } from './routes/evidence.routes.ts';
import { referenceRoutes } from './routes/reference.routes.ts';
import { stockMaterialRoutes } from './routes/stock-material.routes.ts';
import { catalogListRoutes } from './routes/catalog-list.routes.ts';
import { requestableMaterialRoutes } from './routes/requestable-material.routes.ts';
import { materialRequestRoutes } from './routes/material-request.routes.ts';
import { materialRequestDecisionRoutes } from './routes/material-request-decision.routes.ts';
import { materialIssueRoutes } from './routes/material-issue.routes.ts';
import { materialReturnRoutes } from './routes/material-return.routes.ts';
import { replacementRoutes } from './routes/replacement.routes.ts';
import { stockAdjustmentRoutes } from './routes/stock-adjustment.routes.ts';
import { stocktakeRoutes } from './routes/stocktake.routes.ts';
import { materialReceiptRoutes } from './routes/material-receipt.routes.ts';
import { stockMovementRoutes } from './routes/stock-movement.routes.ts';
import { openingBalanceRoutes } from './routes/opening-balance.routes.ts';
import { UserService, type DatabaseClient } from './services/user.service.ts';
import { SessionService } from './services/session.service.ts';
import { CapabilityService } from './services/capability.service.ts';
import { AssetService } from './services/asset.service.ts';
import { AssignmentRecordingService } from './services/assignment-recording.service.ts';
import { BulkReassignmentService } from './services/bulk-reassignment.service.ts';
import { AssignmentCorrectionService } from './services/assignment-correction.service.ts';
import { LoanReturnService } from './services/loan-return.service.ts';
import { NotReturnedService } from './services/not-returned.service.ts';
import { DueDateExtensionService } from './services/due-date-extension.service.ts';
import { LoanService } from './services/loan.service.ts';
import { LoanReadService } from './services/loan-read.service.ts';
import { LoanCorrectionService } from './services/loan-correction.service.ts';
import { RepairReadService } from './services/repair-read.service.ts';
import { RepairService } from './services/repair.service.ts';
import { RepairCorrectionService } from './services/repair-correction.service.ts';
import { VerificationReadService } from './services/verification-read.service.ts';
import { VerificationRoundService } from './services/verification-round.service.ts';
import { VerificationService } from './services/verification.service.ts';
import { RetirementReadService } from './services/retirement-read.service.ts';
import { RetirementService } from './services/retirement.service.ts';
import { AcquisitionService } from './services/acquisition.service.ts';
import { EvidenceService } from './services/evidence.service.ts';
import { StockMaterialService } from './services/stock-material.service.ts';
import { StockMaterialReadService } from './services/stock-material-read.service.ts';
import { CatalogListService } from './services/catalog-list.service.ts';
import { RequestableMaterialService } from './services/requestable-material.service.ts';
import { RequestableMaterialReadService } from './services/requestable-material-read.service.ts';
import { MaterialRequestService } from './services/material-request.service.ts';
import { MaterialRequestDecisionService } from './services/material-request-decision.service.ts';
import { MaterialIssueService } from './services/material-issue.service.ts';
import { MaterialIssueReadService } from './services/material-issue-read.service.ts';
import { MaterialReturnService } from './services/material-return.service.ts';
import { MaterialReturnReadService } from './services/material-return-read.service.ts';
import { ReplacementService } from './services/replacement.service.ts';
import { ReplacementReadService } from './services/replacement-read.service.ts';
import { StockAdjustmentService } from './services/stock-adjustment.service.ts';
import { StockAdjustmentReadService } from './services/stock-adjustment-read.service.ts';
import { StocktakeCountService } from './services/stocktake-count.service.ts';
import { StocktakeReadService } from './services/stocktake-read.service.ts';
import { StocktakeRoundService } from './services/stocktake-round.service.ts';
import { MaterialReceiptReadService } from './services/material-receipt-read.service.ts';
import { StockMovementReadService } from './services/stock-movements.ts';
import { MaterialReceiptService } from './services/material-receipt.service.ts';
import { OpeningBalanceReadService } from './services/opening-balance-read.service.ts';
import { OpeningBalanceService } from './services/opening-balance.service.ts';
import { MaterialRequestReadService } from './services/material-request-read.service.ts';

export interface AppOptions {
  config?: Partial<Config>;
  databaseUrl?: string;
  db?: DatabaseClient | pg.Pool | pg.Client | any;
  secure?: boolean;
  cookieSecret?: string;
  logger?: boolean | AppLoggerOptions | any;
  sessionTtlMs?: number;
  plugin?: (app: FastifyInstance) => Promise<void> | void;
  publicAppOrigin?: string;
  // The current time for business-date rules (F003: an Effective Date is no later than today).
  clock?: () => Date;
}

export function redactSecrets(message: string): string {
  return message.replace(/(postgresql:\/\/[^:]+:)([^@]+)(@)/gi, '$1***$3');
}

/**
 * Builds and composes the Fastify application.
 *
 * Invariants enforced:
 * 1. Factory never calls listen() — listener lifecycle is owned by server entrypoint.
 * 2. Factory never registers process signal handlers (SIGINT/SIGTERM).
 * 3. Single PostgreSQL connection pool is owned and cleaned up on close if not injected.
 * 4. Injected database clients remain caller-owned and are never closed by the app.
 * 5. Plugin order: Error handler -> Logger -> CSRF -> Auth -> Routes.
 * 6. Public routes: /health and /ready at root; /auth/login bootstrap exception.
 * 7. Protected by default: all other unmarked routes fail closed with HTTP 401.
 * 8. /system/info requires authentication and 'system:maintain' capability.
 * 9. Test helper routes (like /test-csrf-token) are strictly forbidden and not registered.
 */
export async function buildApp(options: AppOptions = {}): Promise<FastifyInstance> {
  // 1. Resolve runtime environment and configuration
  const nodeEnv = options.config?.NODE_ENV ?? process.env.NODE_ENV ?? 'development';
  const isProduction = nodeEnv === 'production';
  const secure = options.secure ?? (isProduction ? true : false);

  const rawPublicAppOrigin =
    options.publicAppOrigin ??
    options.config?.PUBLIC_APP_ORIGIN ??
    process.env.PUBLIC_APP_ORIGIN;
  const publicAppOrigin = validatePublicAppOrigin(rawPublicAppOrigin, nodeEnv);

  let app: FastifyInstance | null = null;
  let ownedPool: pg.Pool | null = null;
  let poolEnded = false;

  const closeOwnedPool = async () => {
    if (ownedPool && !poolEnded) {
      poolEnded = true;
      await ownedPool.end();
    }
  };

  try {
    // 2. Resolve database client and pool ownership
    let dbClient: DatabaseClient | any = options.db;

    if (!dbClient) {
      const rawDbUrl =
        options.databaseUrl ??
        options.config?.DATABASE_URL ??
        process.env.DATABASE_URL;

      if (!rawDbUrl || typeof rawDbUrl !== 'string' || rawDbUrl.trim().length === 0) {
        throw new Error('Configuration validation failed: DATABASE_URL is required');
      }

      const trimmedUrl = rawDbUrl.trim();
      if (!trimmedUrl.startsWith('postgresql://')) {
        throw new Error('Configuration validation failed: DATABASE_URL must start with postgresql://');
      }

      try {
        ownedPool = new pg.Pool({ connectionString: trimmedUrl });
      } catch (poolErr) {
        const rawMsg = poolErr instanceof Error ? poolErr.message : String(poolErr);
        throw new Error(redactSecrets(rawMsg));
      }

      ownedPool.on('error', () => {
        // Redact secrets: do not pass raw error or synthetic secrets to logger
        app?.log?.error?.('Unexpected error on idle database pool client');
      });
      dbClient = ownedPool;
    }

    // 3. Configure Fastify server options
    const fastifyOpts: FastifyServerOptions = {};

    if (options.logger === false) {
      fastifyOpts.logger = false;
    } else if (options.logger && typeof options.logger.info === 'function') {
      fastifyOpts.loggerInstance = options.logger;
    } else if (typeof options.logger === 'object' && options.logger !== null) {
      fastifyOpts.logger = getLoggerOptions(options.logger);
    } else {
      fastifyOpts.logger = getLoggerOptions();
    }

    app = Fastify(fastifyOpts);

    // Register pool cleanup hook immediately after Fastify creation if pool is owned
    if (ownedPool) {
      app.addHook('onClose', async () => {
        await closeOwnedPool();
      });
    }

    // 4. Register standardized error handler
    await app.register(errorHandlerPlugin);

    // Fallback 404 handler strictly adhering to API error contract
    app.setNotFoundHandler(
      {
        config: {
          public: true,
          isPublic: true,
        },
      } as any,
      (request, reply) => {
        const notFoundErr = new Error('Requested resource not found') as Error & {
          statusCode: number;
          code: string;
        };
        notFoundErr.statusCode = 404;
        notFoundErr.code = 'NOT_FOUND';
        return errorHandler(notFoundErr as any, request, reply);
      }
    );

    // 5. Register CSRF protection plugin before Auth plugin
    const cookieSecret =
      options.cookieSecret ??
      process.env.COOKIE_SECRET ??
      process.env.CSRF_SECRET;

    const isSigned = isProduction || Boolean(cookieSecret);

    const csrfOpts: CsrfPluginOptions = {
      secure,
      signed: isSigned,
      ...(cookieSecret ? { cookieSecret } : {}),
    };

    await app.register(csrfPlugin, csrfOpts);

    // 6. Instantiate authoritative domain services sharing the resolved DB client
    const userService = new UserService({ db: dbClient });
    const sessionService = new SessionService({
      db: dbClient,
      ttlMs: options.sessionTtlMs,
    });
    const capabilityService = new CapabilityService({ db: dbClient });

    const assetService = new AssetService({ db: dbClient, clock: options.clock });
    const loanService = new LoanService({ db: dbClient, clock: options.clock });
    const loanReadService = new LoanReadService({ db: dbClient, clock: options.clock });
    const loanReturnService = new LoanReturnService({ db: dbClient, clock: options.clock });
    const repairReadService = new RepairReadService({ db: dbClient });
    const verificationReadService = new VerificationReadService({ db: dbClient });
    const retirementReadService = new RetirementReadService({ db: dbClient });
    const notReturnedService = new NotReturnedService({ db: dbClient, clock: options.clock });
    const dueDateExtensionService = new DueDateExtensionService({ db: dbClient });
    const acquisitionService = new AcquisitionService({ db: dbClient });
    const evidenceService = new EvidenceService({ db: dbClient, capabilityService });

    if (!app.hasDecorator('capabilityService')) {
      app.decorate('capabilityService', capabilityService);
    }

    if (!app.hasDecorator('assetService')) {
      app.decorate('assetService', assetService);
    }

    if (!app.hasDecorator('acquisitionService')) {
      app.decorate('acquisitionService', acquisitionService);
    }

    if (!app.hasDecorator('evidenceService')) {
      app.decorate('evidenceService', evidenceService);
    }

    if (!app.hasDecorator('publicAppOrigin')) {
      app.decorate('publicAppOrigin', publicAppOrigin);
    }

    // 7. Register Auth plugin in effective application scope
    // Note: allowTestCsrfRoute is explicitly false to prevent test route exposure
    const authOpts: AuthPluginOptions = {
      db: dbClient,
      userService,
      sessionService,
      secure,
      allowTestCsrfRoute: false,
      publicRoutes: [
        { url: '/health', methods: ['GET', 'HEAD'] },
        { url: '/ready', methods: ['GET', 'HEAD'] },
      ],
    };

    await app.register(authPlugin, authOpts);

    // 8. Register route modules
    // Auth routes mounted once under /auth
    await app.register(authRoutes, {
      prefix: '/auth',
      userService,
      sessionService,
    });

    // System routes mounted once under /system
    await app.register(systemRoutes, {
      prefix: '/system',
      capabilityService,
      db: dbClient,
    });

    // Asset registry routes mounted under /assets
    await app.register(assetRoutes, {
      prefix: '/assets',
      assetService,
      loanReadService,
      repairReadService,
      verificationReadService,
      retirementReadService,
      capabilityService,
      db: dbClient,
      publicAppOrigin,
    });

    await app.register(assignmentRoutes, {
      prefix: '/assets',
      assignmentRecordingService: new AssignmentRecordingService({ db: dbClient, clock: options.clock }),
      assignmentCorrectionService: new AssignmentCorrectionService({ db: dbClient, clock: options.clock }),
      bulkReassignmentService: new BulkReassignmentService({ db: dbClient, clock: options.clock }),
    });

    await app.register(loanRoutes, {
      loanService,
      loanReadService,
      loanReturnService,
      notReturnedService,
      dueDateExtensionService,
      loanCorrectionService: new LoanCorrectionService({ db: dbClient, clock: options.clock }),
      capabilityService,
    });

    await app.register(repairRoutes, {
      repairService: new RepairService({ db: dbClient, clock: options.clock }),
      repairCorrectionService: new RepairCorrectionService({ db: dbClient, clock: options.clock }),
      repairReadService,
      capabilityService,
    });

    await app.register(verificationRoutes, {
      verificationService: new VerificationService({ db: dbClient, clock: options.clock }),
      verificationRoundService: new VerificationRoundService({ db: dbClient }),
      verificationReadService,
      capabilityService,
    });

    await app.register(retirementRoutes, {
      retirementService: new RetirementService({ db: dbClient, clock: options.clock }),
    });

    // F008-T1 (#176): the Stock Material catalog
    await app.register(stockMaterialRoutes, {
      stockMaterialService: new StockMaterialService({ db: dbClient }),
      stockMaterialReadService: new StockMaterialReadService({ db: dbClient }),
      capabilityService,
    });
    // F008-T1, T4 (#176, #179): its Unit, Brand and Material Category lists
    await app.register(catalogListRoutes, {
      catalogListService: new CatalogListService({ db: dbClient }),
      capabilityService,
    });
    // F009-T1 (#203): the Requestable Materials
    await app.register(requestableMaterialRoutes, {
      requestableMaterialService: new RequestableMaterialService({ db: dbClient }),
      requestableMaterialReadService: new RequestableMaterialReadService({ db: dbClient }),
      capabilityService,
    });
    // F009-T4 (#206): the Requester's Material Requests
    await app.register(materialRequestRoutes, {
      materialRequestService: new MaterialRequestService({ db: dbClient }),
      materialRequestReadService: new MaterialRequestReadService({ db: dbClient }),
      requestableMaterialReadService: new RequestableMaterialReadService({ db: dbClient }),
      capabilityService,
    });
    // F011-T1 (#271): the Supply Officer's Decisions on Requested Items
    await app.register(materialRequestDecisionRoutes, {
      materialRequestDecisionService: new MaterialRequestDecisionService({ db: dbClient }),
      capabilityService,
    });
    // F012-T1 (#305): the Supply Officer's Material Issues; F012-T2 (#306): their list and page
    await app.register(materialIssueRoutes, {
      materialIssueService: new MaterialIssueService({ db: dbClient, clock: options.clock }),
      materialIssueReadService: new MaterialIssueReadService({ db: dbClient }),
      capabilityService,
    });
    // F013-T1 (#333): the Supply Officer's Material Returns against a Material Request; F013-T2 (#334): their list and page;
    // F013-T3 (#335): a Material Return without a Material Request
    await app.register(materialReturnRoutes, {
      materialReturnService: new MaterialReturnService({ db: dbClient, clock: options.clock }),
      materialReturnReadService: new MaterialReturnReadService({ db: dbClient }),
      capabilityService,
    });
    // F013-T5 (#337): the Supply Officer's Replacements from a Material Return, their form, page and void
    await app.register(replacementRoutes, {
      replacementService: new ReplacementService({ db: dbClient, clock: options.clock }),
      replacementReadService: new ReplacementReadService({ db: dbClient }),
      capabilityService,
    });
    // F013-T8 (#340): the Supply Officer's Stock Adjustments and their void, and the list and page of material:view
    await app.register(stockAdjustmentRoutes, {
      stockAdjustmentService: new StockAdjustmentService({ db: dbClient, clock: options.clock }),
      stockAdjustmentReadService: new StockAdjustmentReadService({ db: dbClient }),
      capabilityService,
    });
    // F014-T1 (#393): the Supply Officer's opening of a Stocktake Round, and the list, page and Items of material:view.
    // F014-T2 (#394): the counts of its Items, by the database clock (#392 P5).
    await app.register(stocktakeRoutes, {
      stocktakeRoundService: new StocktakeRoundService({ db: dbClient, clock: options.clock }),
      stocktakeCountService: new StocktakeCountService({ db: dbClient }),
      stocktakeReadService: new StocktakeReadService({ db: dbClient, clock: options.clock }),
      capabilityService,
    });
    // F010-T2 (#233): the Opening Balances
    await app.register(openingBalanceRoutes, {
      openingBalanceService: new OpeningBalanceService({ db: dbClient, clock: options.clock }),
      openingBalanceReadService: new OpeningBalanceReadService({ db: dbClient }),
      capabilityService,
    });
    // F010-T3 (#234): the Material Receipts
    await app.register(materialReceiptRoutes, {
      materialReceiptService: new MaterialReceiptService({ db: dbClient, clock: options.clock }),
      materialReceiptReadService: new MaterialReceiptReadService({ db: dbClient }),
      capabilityService,
    });
    // F010-T4 (#235): a Stock Material's Stock Movements
    await app.register(stockMovementRoutes, {
      stockMovementReadService: new StockMovementReadService({ db: dbClient }),
      capabilityService,
    });

    // Acquisition routes mounted under /acquisitions
    await app.register(acquisitionRoutes, {
      prefix: '/acquisitions',
      acquisitionService,
      capabilityService,
      db: dbClient,
    });

    // Evidence routes mounted under /evidence
    await app.register(evidenceRoutes, {
      prefix: '/evidence',
      evidenceService,
      capabilityService,
      db: dbClient,
    });

    // Reference list routes mounted under /references (T4)
    await app.register(referenceRoutes, {
      prefix: '/references',
      db: dbClient,
    });

    // Health and readiness routes mounted at root
    await app.register(healthRoutes, {
      db: dbClient,
    });

    // 9. Execute caller-provided test/extension plugin before finalizing
    if (options.plugin) {
      await options.plugin(app);
    }

    // 10. Finalize plugin registration without listening
    await app.ready();

    return app;
  } catch (initErr) {
    if (app) {
      await app.close().catch(() => {});
    }
    await closeOwnedPool().catch(() => {});
    throw initErr;
  }
}

export const createApp = buildApp;
export default buildApp;
