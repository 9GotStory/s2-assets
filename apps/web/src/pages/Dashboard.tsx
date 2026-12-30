import React, { useEffect, useState } from 'react';
import { useNavigate, Link } from 'react-router';
import { REPAIR_LIST_LABEL, REPAIR_SECTION_LABEL } from '../components/repairFacts';
import { VERIFICATION_ROUND_LABEL } from '../components/verificationFacts';
import { CATALOG_LISTS_LABEL, STOCK_MATERIAL_LABEL } from '../components/materialFacts';
import { REQUESTABLE_MATERIAL_LABEL } from '../components/requestableMaterialFacts';
import { OPENING_BALANCE_LABEL } from '../components/openingBalanceFacts';
import { RECEIVE_MATERIAL_LABEL } from '../components/materialReceiptFacts';
import { ISSUE_MATERIAL_LABEL } from '../components/materialIssueFacts';
import { RETURN_MATERIAL_LABEL } from '../components/materialReturnFacts';
import { STOCK_ADJUSTMENT_LABEL } from '../components/stockAdjustmentFacts';
import { STOCKTAKE_ROUND_LABEL } from '../components/stocktakeFacts';
import { CREATE_MATERIAL_REQUEST_LABEL, MATERIAL_REQUEST_LABEL, MY_MATERIAL_REQUESTS_LABEL, REQUEST_MATERIALS_LABEL } from '../components/materialRequestFacts';

export interface SafeUser {
  id: string;
  username: string;
  is_active: boolean;
  created_at?: string | Date;
  updated_at?: string | Date;
}

export interface SessionCheckResponse {
  user: SafeUser;
  csrfToken: string;
}

export const Dashboard: React.FC = () => {
  const [user, setUser] = useState<SafeUser | null>(null);
  const [csrfToken, setCsrfToken] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isLoggingOut, setIsLoggingOut] = useState(false);
  const [logoutError, setLogoutError] = useState<string | null>(null);
  // F008-T1 (#175 P9): the "วัสดุ" menu shows only to holders of material:view, which the server answers by
  // reading the Stock Material list; anything but a 200 hides it.
  const [canViewMaterials, setCanViewMaterials] = useState(false);
  // F009-T4 (#202 P9): the "ขอเบิกวัสดุ" menu shows only to holders of material-request:create, which the server
  // answers by reading "คำขอของฉัน"; anything but a 200 hides it.
  const [canRequestMaterials, setCanRequestMaterials] = useState(false);
  // F009-T6 (#202 P9): the "คำขอเบิก" menu shows only to holders of material-request:view, which the server answers
  // by reading "คำขอเบิก"; anything but a 200 hides it.
  const [canViewMaterialRequests, setCanViewMaterialRequests] = useState(false);
  // F013-T8 (#340 R14): the "ปรับยอดวัสดุ" menu shows to whoever reads the Stock Adjustment list; anything but a 200
  // hides it.
  const [canViewStockAdjustments, setCanViewStockAdjustments] = useState(false);

  const navigate = useNavigate();

  useEffect(() => {
    const controller = new AbortController();

    const verifySession = async () => {
      try {
        const response = await fetch('/auth/session-check', {
          method: 'GET',
          credentials: 'include',
          signal: controller.signal,
        });

        if (!response.ok) {
          // Unauthenticated, expired, or invalid session -> redirect to login
          navigate('/login', { replace: true });
          return;
        }

        const data: SessionCheckResponse = await response.json();
        if (data && data.user) {
          setUser(data.user);
          // Keep CSRF token in in-memory React state only (never in storage or cookie reads)
          setCsrfToken(data.csrfToken || null);
          setIsLoading(false);
        } else {
          navigate('/login', { replace: true });
        }
      } catch (err: unknown) {
        if (err instanceof DOMException && err.name === 'AbortError') {
          // Component unmounted, ignore abort
          return;
        }
        // Network or unexpected failure -> redirect to login
        navigate('/login', { replace: true });
      }
    };

    verifySession();

    // Shows a menu when reading `url` answers 200; anything else, or a failed read, leaves it hidden.
    const probe = async (url: string, setShown: (shown: boolean) => void) => {
      try {
        const response = await fetch(url, { method: 'GET', credentials: 'include', signal: controller.signal });
        // The answer is read to its end, so the request finishes instead of staying open with the page.
        await response.text();
        setShown(response.ok);
      } catch {
        // An aborted or failed read leaves the menu hidden.
      }
    };

    probe('/stock-materials?limit=1', setCanViewMaterials);
    probe('/my-material-requests?limit=1', setCanRequestMaterials);
    probe('/material-requests?limit=1', setCanViewMaterialRequests);
    probe('/stock-adjustments?limit=1', setCanViewStockAdjustments);

    return () => {
      controller.abort();
    };
  }, [navigate]);

  const handleLogout = async () => {
    if (isLoggingOut) {
      return;
    }

    setIsLoggingOut(true);
    setLogoutError(null);

    try {
      const headers: Record<string, string> = {};
      if (csrfToken) {
        headers['x-csrf-token'] = csrfToken;
      }

      const response = await fetch('/auth/logout', {
        method: 'POST',
        headers,
        credentials: 'include',
      });

      if (response.ok) {
        // Confirmed logout success: clear in-memory state and redirect to login
        setUser(null);
        setCsrfToken(null);
        navigate('/login', { replace: true });
        return;
      }

      // Safe error handling: do NOT present session as revoked if logout failed
      setLogoutError('ไม่สามารถออกจากระบบได้ กรุณาลองใหม่อีกครั้ง');
    } catch {
      // Network failure: do NOT present session as revoked
      setLogoutError('เกิดข้อผิดพลาดในการเชื่อมต่อ ไม่สามารถออกจากระบบได้ กรุณาลองใหม่อีกครั้ง');
    } finally {
      setIsLoggingOut(false);
    }
  };

  if (isLoading) {
    return (
      <main
        style={{
          display: 'flex',
          justifyContent: 'center',
          alignItems: 'center',
          minHeight: '100vh',
          padding: '1rem',
          boxSizing: 'border-box',
          fontFamily: 'system-ui, -apple-system, sans-serif',
          backgroundColor: '#f5f5f5',
        }}
      >
        <div
          role="status"
          aria-live="polite"
          style={{
            fontSize: '1rem',
            color: '#4b5563',
            textAlign: 'center',
          }}
        >
          กำลังตรวจสอบสิทธิ์การเข้าใช้งาน...
        </div>
      </main>
    );
  }

  if (!user) {
    return null;
  }

  return (
    <main
      style={{
        minHeight: '100vh',
        padding: '1.5rem',
        boxSizing: 'border-box',
        fontFamily: 'system-ui, -apple-system, sans-serif',
        backgroundColor: '#f5f5f5',
      }}
    >
      <div
        style={{
          maxWidth: '800px',
          margin: '0 auto',
          backgroundColor: '#ffffff',
          borderRadius: '8px',
          boxShadow: '0 2px 8px rgba(0, 0, 0, 0.1)',
          padding: '2rem',
          boxSizing: 'border-box',
        }}
      >
        <header
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            borderBottom: '1px solid #e5e7eb',
            paddingBottom: '1rem',
            marginBottom: '1.5rem',
            flexWrap: 'wrap',
            gap: '1rem',
          }}
        >
          <h1
            style={{
              fontSize: '1.5rem',
              fontWeight: 600,
              margin: 0,
              color: '#111827',
            }}
          >
            แดชบอร์ด
          </h1>
          <button
            type="button"
            onClick={handleLogout}
            disabled={isLoggingOut}
            aria-busy={isLoggingOut}
            style={{
              padding: '0.5rem 1rem',
              backgroundColor: isLoggingOut ? '#9ca3af' : '#dc2626',
              color: '#ffffff',
              border: 'none',
              borderRadius: '4px',
              fontSize: '0.875rem',
              fontWeight: 500,
              cursor: isLoggingOut ? 'not-allowed' : 'pointer',
              transition: 'background-color 0.2s',
            }}
          >
            {isLoggingOut ? 'กำลังออกจากระบบ...' : 'ออกจากระบบ'}
          </button>
        </header>

        {logoutError && (
          <div
            role="alert"
            aria-live="polite"
            style={{
              padding: '0.75rem',
              marginBottom: '1.5rem',
              borderRadius: '4px',
              backgroundColor: '#fee2e2',
              border: '1px solid #ef4444',
              color: '#991b1b',
              fontSize: '0.875rem',
            }}
          >
            {logoutError}
          </div>
        )}

        <section
          aria-labelledby="user-info-heading"
          style={{
            backgroundColor: '#f9fafb',
            borderRadius: '6px',
            padding: '1.25rem',
            marginBottom: '1.5rem',
          }}
        >
          <h2
            id="user-info-heading"
            style={{
              fontSize: '1.125rem',
              fontWeight: 600,
              marginTop: 0,
              marginBottom: '1rem',
              color: '#374151',
            }}
          >
            ข้อมูลผู้ใช้งาน
          </h2>

          <dl
            style={{
              display: 'grid',
              gridTemplateColumns: 'max-content 1fr',
              gap: '0.75rem 1.5rem',
              margin: 0,
              fontSize: '0.9375rem',
            }}
          >
            <dt style={{ fontWeight: 500, color: '#4b5563' }}>ชื่อผู้ใช้งาน:</dt>
            <dd style={{ margin: 0, color: '#111827', wordBreak: 'break-all' }}>
              {user.username}
            </dd>

            <dt style={{ fontWeight: 500, color: '#4b5563' }}>รหัสผู้ใช้:</dt>
            <dd style={{ margin: 0, color: '#111827', wordBreak: 'break-all' }}>
              {user.id}
            </dd>

            <dt style={{ fontWeight: 500, color: '#4b5563' }}>สถานะบัญชี:</dt>
            <dd style={{ margin: 0, color: '#111827' }}>
              {user.is_active ? 'เปิดใช้งาน' : 'ระงับการใช้งาน'}
            </dd>

            {user.created_at && (
              <>
                <dt style={{ fontWeight: 500, color: '#4b5563' }}>วันที่สร้างบัญชี:</dt>
                <dd style={{ margin: 0, color: '#111827' }}>
                  {typeof user.created_at === 'string'
                    ? user.created_at
                    : user.created_at.toISOString()}
                </dd>
              </>
            )}
          </dl>
        </section>

        <section
          aria-labelledby="registry-heading"
          style={{
            backgroundColor: '#f9fafb',
            borderRadius: '6px',
            padding: '1.25rem',
            marginBottom: '1.5rem',
          }}
        >
          <h2
            id="registry-heading"
            style={{
              fontSize: '1.125rem',
              fontWeight: 600,
              marginTop: 0,
              marginBottom: '0.5rem',
              color: '#374151',
            }}
          >
            งานทะเบียนครุภัณฑ์ (Asset Registry)
          </h2>
          <p style={{ margin: '0 0 1rem 0', fontSize: '0.875rem', color: '#4b5563' }}>
            ระบบบันทึกและจัดการข้อมูลครุภัณฑ์รายชิ้น
          </p>
          <div style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap' }}>
            <Link
              to="/assets/register"
              id="nav-asset-register"
              style={{
                display: 'inline-block',
                padding: '0.5rem 1rem',
                backgroundColor: '#2563eb',
                color: '#ffffff',
                textDecoration: 'none',
                borderRadius: '4px',
                fontSize: '0.875rem',
                fontWeight: 500,
              }}
            >
              + ลงทะเบียนครุภัณฑ์ใหม่
            </Link>
            <Link
              to="/assets/bulk-register"
              id="nav-asset-bulk-register"
              style={{
                display: 'inline-block',
                padding: '0.5rem 1rem',
                backgroundColor: '#1d4ed8',
                color: '#ffffff',
                textDecoration: 'none',
                borderRadius: '4px',
                fontSize: '0.875rem',
                fontWeight: 500,
              }}
            >
              + ลงทะเบียนแบบกลุ่ม (Bulk)
            </Link>
            <Link
              to="/assets/search"
              id="nav-asset-search"
              style={{
                display: 'inline-block',
                padding: '0.5rem 1rem',
                backgroundColor: '#4b5563',
                color: '#ffffff',
                textDecoration: 'none',
                borderRadius: '4px',
                fontSize: '0.875rem',
                fontWeight: 500,
              }}
            >
              🔍 ค้นหาครุภัณฑ์
            </Link>
            <Link
              to="/admin/references"
              id="nav-reference-lists"
              style={{
                display: 'inline-block',
                padding: '0.5rem 1rem',
                backgroundColor: '#ffffff',
                color: '#374151',
                border: '1px solid #d1d5db',
                textDecoration: 'none',
                borderRadius: '4px',
                fontSize: '0.875rem',
                fontWeight: 500,
              }}
            >
              🗂️ รายการข้อมูลอ้างอิง
            </Link>
          </div>
        </section>

        <section
          aria-labelledby="acquisition-heading"
          style={{
            backgroundColor: '#f9fafb',
            borderRadius: '6px',
            padding: '1.25rem',
            marginBottom: '1.5rem',
          }}
        >
          <h2
            id="acquisition-heading"
            style={{
              fontSize: '1.125rem',
              fontWeight: 600,
              marginTop: 0,
              marginBottom: '0.5rem',
              color: '#374151',
            }}
          >
            การได้มาของครุภัณฑ์ (Acquisitions)
          </h2>
          <p style={{ margin: '0 0 1rem 0', fontSize: '0.875rem', color: '#4b5563' }}>
            บันทึกและจัดการรายการอ้างอิงการได้มาแบบกลุ่ม/จัดซื้อรวม (Lightweight Acquisition)
          </p>
          <div style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap' }}>
            <Link
              to="/acquisitions/new"
              id="nav-acquisition-create"
              style={{
                display: 'inline-block',
                padding: '0.5rem 1rem',
                backgroundColor: '#059669',
                color: '#ffffff',
                textDecoration: 'none',
                borderRadius: '4px',
                fontSize: '0.875rem',
                fontWeight: 500,
              }}
            >
              + บันทึกข้อมูลการได้มาใหม่
            </Link>
            <Link
              to="/acquisitions"
              id="nav-acquisition-list"
              style={{
                display: 'inline-block',
                padding: '0.5rem 1rem',
                backgroundColor: '#ffffff',
                color: '#065f46',
                textDecoration: 'none',
                border: '1px solid #059669',
                borderRadius: '4px',
                fontSize: '0.875rem',
                fontWeight: 500,
              }}
            >
              รายการการได้มา
            </Link>
          </div>
        </section>

        <section
          aria-labelledby="loan-heading"
          style={{
            backgroundColor: '#f9fafb',
            borderRadius: '6px',
            padding: '1.25rem',
            marginBottom: '1.5rem',
          }}
        >
          <h2
            id="loan-heading"
            style={{
              fontSize: '1.125rem',
              fontWeight: 600,
              marginTop: 0,
              marginBottom: '0.5rem',
              color: '#374151',
            }}
          >
            การยืม
          </h2>
          <p style={{ margin: '0 0 1rem 0', fontSize: '0.875rem', color: '#4b5563' }}>
            ดูว่าใครยืมครุภัณฑ์ใดอยู่ คืนแล้วเท่าใด และรายการใดเกินกำหนด
          </p>
          <div style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap' }}>
            <Link
              to="/loans"
              id="nav-loan-list"
              style={{
                display: 'inline-block',
                padding: '0.5rem 1rem',
                backgroundColor: '#4b5563',
                color: '#ffffff',
                textDecoration: 'none',
                borderRadius: '4px',
                fontSize: '0.875rem',
                fontWeight: 500,
              }}
            >
              รายการยืม
            </Link>
          </div>
        </section>

        <section
          aria-labelledby="repair-heading"
          style={{
            backgroundColor: '#f9fafb',
            borderRadius: '6px',
            padding: '1.25rem',
            marginBottom: '1.5rem',
          }}
        >
          <h2
            id="repair-heading"
            style={{
              fontSize: '1.125rem',
              fontWeight: 600,
              marginTop: 0,
              marginBottom: '0.5rem',
              color: '#374151',
            }}
          >
            {REPAIR_SECTION_LABEL}
          </h2>
          <p style={{ margin: '0 0 1rem 0', fontSize: '0.875rem', color: '#4b5563' }}>
            ดูว่าครุภัณฑ์ใดอยู่ระหว่างซ่อมหรือบำรุงรักษา ใครเป็นผู้ซ่อม และแต่ละงานได้ผลอย่างไร
          </p>
          <div style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap' }}>
            <Link
              to="/repairs"
              id="nav-repair-list"
              style={{
                display: 'inline-block',
                padding: '0.5rem 1rem',
                backgroundColor: '#4b5563',
                color: '#ffffff',
                textDecoration: 'none',
                borderRadius: '4px',
                fontSize: '0.875rem',
                fontWeight: 500,
              }}
            >
              {REPAIR_LIST_LABEL}
            </Link>
          </div>
        </section>

        <section
          aria-labelledby="verification-heading"
          style={{
            backgroundColor: '#f9fafb',
            borderRadius: '6px',
            padding: '1.25rem',
            marginBottom: '1.5rem',
          }}
        >
          <h2
            id="verification-heading"
            style={{
              fontSize: '1.125rem',
              fontWeight: 600,
              marginTop: 0,
              marginBottom: '0.5rem',
              color: '#374151',
            }}
          >
            ตรวจประจำปี
          </h2>
          <p style={{ margin: '0 0 1rem 0', fontSize: '0.875rem', color: '#4b5563' }}>
            ดูรอบตรวจครุภัณฑ์ประจำปีและรายการครุภัณฑ์ในแต่ละรอบ
          </p>
          <div style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap' }}>
            <Link
              to="/verification-rounds"
              id="nav-verification-round-list"
              style={{
                display: 'inline-block',
                padding: '0.5rem 1rem',
                backgroundColor: '#4b5563',
                color: '#ffffff',
                textDecoration: 'none',
                borderRadius: '4px',
                fontSize: '0.875rem',
                fontWeight: 500,
              }}
            >
              {VERIFICATION_ROUND_LABEL}
            </Link>
          </div>
        </section>

        {canViewMaterials && (
          <section
            aria-labelledby="material-heading"
            id="nav-material-section"
            style={{
              backgroundColor: '#f9fafb',
              borderRadius: '6px',
              padding: '1.25rem',
              marginBottom: '1.5rem',
            }}
          >
            <h2
              id="material-heading"
              style={{
                fontSize: '1.125rem',
                fontWeight: 600,
                marginTop: 0,
                marginBottom: '0.5rem',
                color: '#374151',
              }}
            >
              {STOCK_MATERIAL_LABEL}
            </h2>
            <p style={{ margin: '0 0 1rem 0', fontSize: '0.875rem', color: '#4b5563' }}>
              ดูและค้นหารายการวัสดุสิ้นเปลือง พร้อมหน่วยนับของแต่ละรายการ ดูแลรายการยี่ห้อ หมวดวัสดุ หน่วยนับ แหล่งที่มา และวิธีได้มา วัสดุสำหรับขอเบิก และยอดตั้งต้น
            </p>
            <div style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap' }}>
              <Link
                to="/stock-materials"
                id="nav-stock-material-list"
                style={{
                  display: 'inline-block',
                  padding: '0.5rem 1rem',
                  backgroundColor: '#4b5563',
                  color: '#ffffff',
                  textDecoration: 'none',
                  borderRadius: '4px',
                  fontSize: '0.875rem',
                  fontWeight: 500,
                }}
              >
                รายการ{STOCK_MATERIAL_LABEL}
              </Link>
              <Link
                to="/stock-materials/lists"
                id="nav-catalog-lists"
                style={{
                  display: 'inline-block',
                  padding: '0.5rem 1rem',
                  backgroundColor: '#4b5563',
                  color: '#ffffff',
                  textDecoration: 'none',
                  borderRadius: '4px',
                  fontSize: '0.875rem',
                  fontWeight: 500,
                }}
              >
                {CATALOG_LISTS_LABEL}
              </Link>
              {/* F009-T1 (#203, #202 P9): the Requestable Materials, read with material:view as the Stock Materials are. */}
              <Link
                to="/requestable-materials"
                id="nav-requestable-material-list"
                style={{
                  display: 'inline-block',
                  padding: '0.5rem 1rem',
                  backgroundColor: '#4b5563',
                  color: '#ffffff',
                  textDecoration: 'none',
                  borderRadius: '4px',
                  fontSize: '0.875rem',
                  fontWeight: 500,
                }}
              >
                {REQUESTABLE_MATERIAL_LABEL}
              </Link>
              {/* F010-T2 (#233, #231 Q24): the Opening Balances, read with material:view as the Stock Materials are. */}
              <Link
                to="/opening-balances"
                id="nav-opening-balance-list"
                style={{
                  display: 'inline-block',
                  padding: '0.5rem 1rem',
                  backgroundColor: '#4b5563',
                  color: '#ffffff',
                  textDecoration: 'none',
                  borderRadius: '4px',
                  fontSize: '0.875rem',
                  fontWeight: 500,
                }}
              >
                {OPENING_BALANCE_LABEL}
              </Link>
              {/* F010-T3 (#234, #231 Q24): the Material Receipts, read with material:view as the Stock Materials are. */}
              <Link
                to="/material-receipts"
                id="nav-material-receipt-list"
                style={{
                  display: 'inline-block',
                  padding: '0.5rem 1rem',
                  backgroundColor: '#4b5563',
                  color: '#ffffff',
                  textDecoration: 'none',
                  borderRadius: '4px',
                  fontSize: '0.875rem',
                  fontWeight: 500,
                }}
              >
                {RECEIVE_MATERIAL_LABEL}
              </Link>
              {/* F012-T2 (#306 R8, #304 Q19, Q24): the Material Issues, read with material-request:view, which the "คำขอเบิก"
                  probe answers. */}
              {canViewMaterialRequests && (
                <Link
                  to="/material-issues"
                  id="nav-material-issue-list"
                  style={{
                    display: 'inline-block',
                    padding: '0.5rem 1rem',
                    backgroundColor: '#4b5563',
                    color: '#ffffff',
                    textDecoration: 'none',
                    borderRadius: '4px',
                    fontSize: '0.875rem',
                    fontWeight: 500,
                  }}
                >
                  {ISSUE_MATERIAL_LABEL}
                </Link>
              )}
              {/* F013-T2 (#334 R6, #332 Q17, Q19): the Material Returns beside it, read with the same capability. */}
              {canViewMaterialRequests && (
                <Link
                  to="/material-returns"
                  id="nav-material-return-list"
                  style={{
                    display: 'inline-block',
                    padding: '0.5rem 1rem',
                    backgroundColor: '#4b5563',
                    color: '#ffffff',
                    textDecoration: 'none',
                    borderRadius: '4px',
                    fontSize: '0.875rem',
                    fontWeight: 500,
                  }}
                >
                  {RETURN_MATERIAL_LABEL}
                </Link>
              )}
              {/* F013-T8 (#340 R14, #332 Q17, Q19): the Stock Adjustments, for whoever reads their list. */}
              {canViewStockAdjustments && (
                <Link
                  to="/stock-adjustments"
                  id="nav-stock-adjustment-list"
                  style={{
                    display: 'inline-block',
                    padding: '0.5rem 1rem',
                    backgroundColor: '#4b5563',
                    color: '#ffffff',
                    textDecoration: 'none',
                    borderRadius: '4px',
                    fontSize: '0.875rem',
                    fontWeight: 500,
                  }}
                >
                  {STOCK_ADJUSTMENT_LABEL}
                </Link>
              )}
              {/* F014-T1 (#393, #392 Q18): the Stocktake Rounds, read with material:view as the Stock Materials are. */}
              <Link
                to="/stocktake-rounds"
                id="nav-stocktake-round-list"
                style={{
                  display: 'inline-block',
                  padding: '0.5rem 1rem',
                  backgroundColor: '#4b5563',
                  color: '#ffffff',
                  textDecoration: 'none',
                  borderRadius: '4px',
                  fontSize: '0.875rem',
                  fontWeight: 500,
                }}
              >
                {STOCKTAKE_ROUND_LABEL}
              </Link>
            </div>
          </section>
        )}

        {canRequestMaterials && (
          <section
            aria-labelledby="material-request-heading"
            id="nav-material-request-section"
            style={{
              backgroundColor: '#f9fafb',
              borderRadius: '6px',
              padding: '1.25rem',
              marginBottom: '1.5rem',
            }}
          >
            <h2
              id="material-request-heading"
              style={{
                fontSize: '1.125rem',
                fontWeight: 600,
                marginTop: 0,
                marginBottom: '0.5rem',
                color: '#374151',
              }}
            >
              {REQUEST_MATERIALS_LABEL}
            </h2>
            <p style={{ margin: '0 0 1rem 0', fontSize: '0.875rem', color: '#4b5563' }}>
              สร้างคำขอเบิกจากวัสดุสำหรับขอเบิกที่ต้องใช้ และติดตามคำขอเบิกของตนเอง
            </p>
            <div style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap' }}>
              <Link
                to="/my-material-requests"
                id="nav-my-material-request-list"
                style={{
                  display: 'inline-block',
                  padding: '0.5rem 1rem',
                  backgroundColor: '#4b5563',
                  color: '#ffffff',
                  textDecoration: 'none',
                  borderRadius: '4px',
                  fontSize: '0.875rem',
                  fontWeight: 500,
                }}
              >
                {MY_MATERIAL_REQUESTS_LABEL}
              </Link>
              <Link
                to="/my-material-requests/new"
                id="nav-material-request-create"
                style={{
                  display: 'inline-block',
                  padding: '0.5rem 1rem',
                  backgroundColor: '#4b5563',
                  color: '#ffffff',
                  textDecoration: 'none',
                  borderRadius: '4px',
                  fontSize: '0.875rem',
                  fontWeight: 500,
                }}
              >
                {CREATE_MATERIAL_REQUEST_LABEL}
              </Link>
            </div>
          </section>
        )}

        {canViewMaterialRequests && (
          <section
            aria-labelledby="all-material-request-heading"
            id="nav-all-material-request-section"
            style={{
              backgroundColor: '#f9fafb',
              borderRadius: '6px',
              padding: '1.25rem',
              marginBottom: '1.5rem',
            }}
          >
            <h2
              id="all-material-request-heading"
              style={{
                fontSize: '1.125rem',
                fontWeight: 600,
                marginTop: 0,
                marginBottom: '0.5rem',
                color: '#374151',
              }}
            >
              {MATERIAL_REQUEST_LABEL}
            </h2>
            <p style={{ margin: '0 0 1rem 0', fontSize: '0.875rem', color: '#4b5563' }}>
              ดู{MATERIAL_REQUEST_LABEL}ของผู้ขอเบิกทุกคนและสถานะของแต่ละคำขอ แบบอ่านอย่างเดียว
            </p>
            <div style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap' }}>
              <Link
                to="/material-requests"
                id="nav-all-material-request-list"
                style={{
                  display: 'inline-block',
                  padding: '0.5rem 1rem',
                  backgroundColor: '#4b5563',
                  color: '#ffffff',
                  textDecoration: 'none',
                  borderRadius: '4px',
                  fontSize: '0.875rem',
                  fontWeight: 500,
                }}
              >
                รายการ{MATERIAL_REQUEST_LABEL}
              </Link>
            </div>
          </section>
        )}
      </div>
    </main>
  );
};

export default Dashboard;
