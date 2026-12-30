import React, { useEffect, useState, useRef } from 'react';
import type { RouteObject } from 'react-router';
import { createBrowserRouter, Navigate, useNavigate, useParams, Link } from 'react-router';
import { Login } from './pages/Login';
import { Dashboard } from './pages/Dashboard';
import { AssetRegister } from './pages/AssetRegister';
import { AssetSearch } from './pages/AssetSearch';
import { AssetDetail } from './pages/AssetDetail';
import { AcquisitionCreate } from './pages/AcquisitionCreate';
import { AcquisitionDetail } from './pages/AcquisitionDetail';
import { AcquisitionList } from './pages/AcquisitionList';
import { AssetBulkRegister } from './pages/AssetBulkRegister';
import { ReferenceAdmin } from './pages/ReferenceAdmin';
import { LoanDetail } from './pages/LoanDetail';
import { LoanList } from './pages/LoanList';
import { RepairDetail } from './pages/RepairDetail';
import { RepairList } from './pages/RepairList';
import { VerificationRoundDetail } from './pages/VerificationRoundDetail';
import { VerificationRoundList } from './pages/VerificationRoundList';
import { StockMaterialList } from './pages/StockMaterialList';
import { StockMaterialCreate } from './pages/StockMaterialCreate';
import { StockMaterialDetail } from './pages/StockMaterialDetail';
import { CatalogListMaintenance } from './pages/CatalogListMaintenance';
import { RequestableMaterialList } from './pages/RequestableMaterialList';
import { RequestableMaterialCreate } from './pages/RequestableMaterialCreate';
import { RequestableMaterialDetail } from './pages/RequestableMaterialDetail';
import { MaterialRequestList } from './pages/MaterialRequestList';
import { OpeningBalanceList } from './pages/OpeningBalanceList';
import { OpeningBalanceForm } from './pages/OpeningBalanceForm';
import { OpeningBalanceDetail } from './pages/OpeningBalanceDetail';
import { MaterialReceiptList } from './pages/MaterialReceiptList';
import { MaterialReceiptForm } from './pages/MaterialReceiptForm';
import { MaterialReceiptDetail } from './pages/MaterialReceiptDetail';
import { MaterialRequestCreate } from './pages/MaterialRequestCreate';
import { MaterialRequestDetail } from './pages/MaterialRequestDetail';
import { MaterialIssueCreate } from './pages/MaterialIssueCreate';
import { MaterialReturnCreate } from './pages/MaterialReturnCreate';
import { MaterialReturnDetail } from './pages/MaterialReturnDetail';
import { MaterialReturnList } from './pages/MaterialReturnList';
import { MaterialReturnWithoutRequest } from './pages/MaterialReturnWithoutRequest';
import { ReplacementCreate } from './pages/ReplacementCreate';
import { ReplacementDetail } from './pages/ReplacementDetail';
import { StockAdjustmentCreate } from './pages/StockAdjustmentCreate';
import { StockAdjustmentDetail } from './pages/StockAdjustmentDetail';
import { StockAdjustmentList } from './pages/StockAdjustmentList';
import { StocktakeItemDetail } from './pages/StocktakeItemDetail';
import { StocktakeRoundDetail } from './pages/StocktakeRoundDetail';
import { StocktakeRoundList } from './pages/StocktakeRoundList';
import { MaterialIssueList } from './pages/MaterialIssueList';
import { MaterialIssueDetail } from './pages/MaterialIssueDetail';
import { MaterialIssueCorrect } from './pages/MaterialIssueCorrect';

export const ProtectedDetailBoundary: React.FC = () => {
  const navigate = useNavigate();
  const params = useParams<{ id: string }>();
  const [sessionVerified, setSessionVerified] = useState(false);
  const [boundaryError, setBoundaryError] = useState<string | null>(null);
  const [actorEpoch, setActorEpoch] = useState(0);

  const boundaryGenRef = useRef<number>(0);
  const currentActorIdRef = useRef<string | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  const isMountedRef = useRef<boolean>(true);

  const revalidate = async () => {
    const targetId = params.id;
    if (!targetId || !isMountedRef.current) {
      if (!targetId && isMountedRef.current) {
        setBoundaryError('ไม่พบรหัสครุภัณฑ์ที่ต้องการเรียกดู');
        setSessionVerified(false);
      }
      return;
    }

    // 1. Advance generation counter and abort in-flight work
    const currentGen = ++boundaryGenRef.current;
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
    }
    const controller = new AbortController();
    abortControllerRef.current = controller;

    // 2. Hide protected data before revalidation
    setSessionVerified(false);
    setBoundaryError(null);

    try {
      // Step A: Current session validation
      const sessionRes = await fetch('/auth/session-check', {
        method: 'GET',
        credentials: 'include',
        signal: controller.signal,
      });

      // Guard: Discard obsolete response immediately
      if (
        !isMountedRef.current ||
        currentGen !== boundaryGenRef.current ||
        params.id !== targetId ||
        controller.signal.aborted
      ) {
        return;
      }

      if (!sessionRes.ok) {
        if (isMountedRef.current && currentGen === boundaryGenRef.current && !controller.signal.aborted) {
          currentActorIdRef.current = null;
          navigate('/login', { replace: true });
        }
        return;
      }

      let sessionData: any = null;
      try {
        sessionData = await sessionRes.json();
      } catch (parseErr: unknown) {
        if (
          !isMountedRef.current ||
          currentGen !== boundaryGenRef.current ||
          params.id !== targetId ||
          controller.signal.aborted ||
          (parseErr instanceof DOMException && parseErr.name === 'AbortError')
        ) {
          return;
        }
        sessionData = null;
      }

      if (
        !isMountedRef.current ||
        currentGen !== boundaryGenRef.current ||
        params.id !== targetId ||
        controller.signal.aborted
      ) {
        return;
      }

      const actorId = sessionData?.user?.id;
      if (!actorId) {
        if (isMountedRef.current && currentGen === boundaryGenRef.current && !controller.signal.aborted) {
          currentActorIdRef.current = null;
          navigate('/login', { replace: true });
        }
        return;
      }

      if (currentActorIdRef.current !== null && currentActorIdRef.current !== actorId) {
        // Actor transitioned
        if (isMountedRef.current) {
          setActorEpoch((prev) => prev + 1);
        }
      }
      currentActorIdRef.current = actorId;

      // Step B: asset:view preflight GET /assets/:id
      const preflightRes = await fetch(`/assets/${targetId}`, {
        method: 'GET',
        credentials: 'include',
        signal: controller.signal,
      });

      // Guard: Discard obsolete response immediately
      if (
        !isMountedRef.current ||
        currentGen !== boundaryGenRef.current ||
        params.id !== targetId ||
        controller.signal.aborted
      ) {
        return;
      }

      if (preflightRes.status === 401) {
        if (isMountedRef.current && currentGen === boundaryGenRef.current && !controller.signal.aborted) {
          currentActorIdRef.current = null;
          navigate('/login', { replace: true });
        }
        return;
      }

      if (preflightRes.status === 403) {
        if (isMountedRef.current && currentGen === boundaryGenRef.current && !controller.signal.aborted) {
          setBoundaryError('คุณไม่มีสิทธิ์เข้าถึงข้อมูลครุภัณฑ์นี้ (403 Forbidden)');
          setSessionVerified(false);
        }
        return;
      }

      if (preflightRes.status === 404) {
        if (isMountedRef.current && currentGen === boundaryGenRef.current && !controller.signal.aborted) {
          setBoundaryError('ไม่พบข้อมูลครุภัณฑ์ที่ระบุ (404 Not Found)');
          setSessionVerified(false);
        }
        return;
      }

      if (!preflightRes.ok) {
        if (isMountedRef.current && currentGen === boundaryGenRef.current && !controller.signal.aborted) {
          setBoundaryError('การตรวจสอบสิทธิ์การเข้าถึงข้อมูลครุภัณฑ์ล้มเหลว');
          setSessionVerified(false);
        }
        return;
      }

      // Preflight succeeded; discard preflight payload and authorize mount
      if (isMountedRef.current && currentGen === boundaryGenRef.current && !controller.signal.aborted) {
        setSessionVerified(true);
      }
    } catch (err: unknown) {
      if (
        !isMountedRef.current ||
        controller.signal.aborted ||
        currentGen !== boundaryGenRef.current ||
        (err instanceof DOMException && err.name === 'AbortError')
      ) {
        return;
      }
      if (isMountedRef.current && currentGen === boundaryGenRef.current && params.id === targetId) {
        setBoundaryError('เกิดข้อผิดพลาดในการเชื่อมต่อเครือข่าย');
        setSessionVerified(false);
      }
    }
  };

  useEffect(() => {
    isMountedRef.current = true;
    revalidate();

    let isWindowBlurred = false;

    const handleBlur = () => {
      isWindowBlurred = true;
    };

    const handleFocus = () => {
      if (isWindowBlurred) {
        isWindowBlurred = false;
        revalidate();
      }
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible' && isWindowBlurred) {
        isWindowBlurred = false;
        revalidate();
      } else if (document.visibilityState === 'hidden') {
        isWindowBlurred = true;
      }
    };

    window.addEventListener('blur', handleBlur);
    window.addEventListener('focus', handleFocus);
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      isMountedRef.current = false;
      ++boundaryGenRef.current;
      window.removeEventListener('blur', handleBlur);
      window.removeEventListener('focus', handleFocus);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      abortControllerRef.current?.abort();
      setSessionVerified(false);
    };
  }, [params.id]);

  if (boundaryError) {
    return (
      <main
        style={{
          minHeight: '100vh',
          backgroundColor: '#f3f4f6',
          padding: '2rem 1rem',
          fontFamily:
            '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif',
        }}
      >
        <div
          role="alert"
          id="detail-boundary-error"
          style={{
            maxWidth: '800px',
            margin: '2rem auto',
            padding: '1.25rem',
            borderRadius: '6px',
            backgroundColor: '#fee2e2',
            border: '1px solid #ef4444',
            color: '#991b1b',
            fontSize: '0.875rem',
            textAlign: 'center',
          }}
        >
          <p style={{ margin: '0 0 1rem 0', fontWeight: 600 }}>{boundaryError}</p>
          <Link
            to="/dashboard"
            id="back-dashboard-btn"
            style={{
              color: '#2563eb',
              textDecoration: 'underline',
              fontSize: '0.875rem',
            }}
          >
            ← กลับสู่แดชบอร์ด
          </Link>
        </div>
      </main>
    );
  }

  if (!sessionVerified) {
    return (
      <div
        id="detail-verifying-boundary"
        style={{ maxWidth: '800px', margin: '2rem auto', padding: '1rem', textAlign: 'center' }}
      >
        <p style={{ color: '#4b5563' }}>กำลังตรวจสอบสิทธิ์การเข้าถึงข้อมูล...</p>
        <Link
          to="/dashboard"
          id="detail-boundary-back-link"
          style={{
            color: '#2563eb',
            textDecoration: 'underline',
            fontSize: '0.875rem',
          }}
        >
          ← กลับสู่แดชบอร์ด
        </Link>
      </div>
    );
  }

  return <AssetDetail key={`${currentActorIdRef.current}-${actorEpoch}-${params.id}`} />;
};

export const routes: RouteObject[] = [
  {
    path: '/',
    element: <Navigate to="/login" replace />,
  },
  {
    path: '/login',
    element: <Login />,
  },
  {
    path: '/dashboard',
    element: <Dashboard />,
  },
  {
    path: '/assets/register',
    element: <AssetRegister />,
  },
  {
    path: '/assets/bulk-register',
    element: <AssetBulkRegister />,
  },
  {
    path: '/assets/search',
    element: <AssetSearch />,
  },
  {
    path: '/assets/:id',
    element: <ProtectedDetailBoundary />,
  },
  {
    path: '/acquisitions',
    element: <AcquisitionList />,
  },
  {
    path: '/acquisitions/new',
    element: <AcquisitionCreate />,
  },
  {
    path: '/acquisitions/:id',
    element: <AcquisitionDetail />,
  },
  {
    path: '/loans',
    element: <LoanList />,
  },
  {
    path: '/loans/:id',
    element: <LoanDetail />,
  },
  {
    path: '/repairs',
    element: <RepairList />,
  },
  {
    path: '/repairs/:id',
    element: <RepairDetail />,
  },
  {
    path: '/verification-rounds',
    element: <VerificationRoundList />,
  },
  {
    path: '/verification-rounds/:id',
    element: <VerificationRoundDetail />,
  },
  {
    path: '/admin/references',
    element: <ReferenceAdmin />,
  },
  {
    path: '/stock-materials',
    element: <StockMaterialList />,
  },
  {
    path: '/stock-materials/new',
    element: <StockMaterialCreate />,
  },
  {
    path: '/stock-materials/lists',
    element: <CatalogListMaintenance />,
  },
  {
    path: '/stock-materials/:id',
    element: <StockMaterialDetail />,
  },
  {
    path: '/requestable-materials',
    element: <RequestableMaterialList />,
  },
  {
    path: '/requestable-materials/new',
    element: <RequestableMaterialCreate />,
  },
  {
    path: '/requestable-materials/:id',
    element: <RequestableMaterialDetail />,
  },
  // F009-T4 (#206): the Requester's Material Requests
  {
    path: '/my-material-requests',
    element: <MaterialRequestList />,
  },
  {
    path: '/my-material-requests/new',
    element: <MaterialRequestCreate />,
  },
  // F009-T6 (#208): "คำขอเบิก", every person's Material Requests for Supply Officers and Administrators
  {
    path: '/material-requests',
    element: <MaterialRequestList scope="all" />,
  },
  {
    path: '/material-requests/:id',
    element: <MaterialRequestDetail />,
  },
  // F012-T1 (#305): the issue form of a Material Request, "จ่ายวัสดุ"
  {
    path: '/material-requests/:id/issue',
    element: <MaterialIssueCreate />,
  },
  // F013-T1 (#333 R12): the return form of a Material Request, "รับคืนวัสดุ"
  {
    path: '/material-requests/:id/return',
    element: <MaterialReturnCreate />,
  },
  // F010-T2 (#233): "ยอดตั้งต้น", its Draft form and each Opening Balance's page
  {
    path: '/opening-balances',
    element: <OpeningBalanceList />,
  },
  {
    path: '/opening-balances/new',
    element: <OpeningBalanceForm />,
  },
  {
    path: '/opening-balances/:id',
    element: <OpeningBalanceDetail />,
  },
  {
    path: '/opening-balances/:id/edit',
    element: <OpeningBalanceForm />,
  },
  // F010-T7 (#238): "แก้ไขรายการที่บันทึกผิด", the correction of a confirmed Opening Balance
  {
    path: '/opening-balances/:id/correct',
    element: <OpeningBalanceForm correcting />,
  },
  // F010-T3 (#234): "รับวัสดุ", the Material Receipt Draft form and each Material Receipt's page
  {
    path: '/material-receipts',
    element: <MaterialReceiptList />,
  },
  {
    path: '/material-receipts/new',
    element: <MaterialReceiptForm />,
  },
  {
    path: '/material-receipts/:id',
    element: <MaterialReceiptDetail />,
  },
  {
    path: '/material-receipts/:id/edit',
    element: <MaterialReceiptForm />,
  },
  // F010-T6 (#237): "แก้ไขรายการที่บันทึกผิด", the Receipt Correction of a Received Material Receipt
  {
    path: '/material-receipts/:id/correct',
    element: <MaterialReceiptForm correcting />,
  },
  // F012-T2 (#306): "จ่ายวัสดุ", the Material Issues, and each Material Issue's page
  {
    path: '/material-issues',
    element: <MaterialIssueList />,
  },
  {
    path: '/material-issues/:id',
    element: <MaterialIssueDetail />,
  },
  // F013-T7 (#339): "แก้ไขรายการที่บันทึกผิด", the Issue Correction of a Material Issue
  {
    path: '/material-issues/:id/correct',
    element: <MaterialIssueCorrect />,
  },
  // F013-T2 (#334): "รับคืนวัสดุ", the Material Returns, and each Material Return's page
  {
    path: '/material-returns',
    element: <MaterialReturnList />,
  },
  // F013-T3 (#335 R14): "รับคืนวัสดุที่ไม่มีคำขอ", before `:id` takes "new"
  {
    path: '/material-returns/new',
    element: <MaterialReturnWithoutRequest />,
  },
  {
    path: '/material-returns/:id',
    element: <MaterialReturnDetail />,
  },
  // F013-T5 (#337 R13): "จ่ายทดแทน" from a Material Return, and each Replacement's page
  {
    path: '/material-returns/:id/replacements/new',
    element: <ReplacementCreate />,
  },
  {
    path: '/replacements/:id',
    element: <ReplacementDetail />,
  },
  // F013-T8 (#340 R14): "ปรับยอดวัสดุ", the Stock Adjustments, the form before `:id` takes "new", and each one's page
  {
    path: '/stock-adjustments',
    element: <StockAdjustmentList />,
  },
  {
    path: '/stock-adjustments/new',
    element: <StockAdjustmentCreate />,
  },
  {
    path: '/stock-adjustments/:id',
    element: <StockAdjustmentDetail />,
  },
  // F014-T1 (#393, #392 Q18): "รอบตรวจนับวัสดุ", the Stocktake Rounds, and each one's page
  {
    path: '/stocktake-rounds',
    element: <StocktakeRoundList />,
  },
  {
    path: '/stocktake-rounds/:id',
    element: <StocktakeRoundDetail />,
  },
  // F014-T2 (#394): a Stocktake Item's page, where it is counted
  {
    path: '/stocktake-rounds/:id/items/:itemId',
    element: <StocktakeItemDetail />,
  },
];

export const router = createBrowserRouter(routes);
