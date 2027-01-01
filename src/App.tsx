import React, { Suspense, lazy } from 'react';
import { Capacitor } from '@capacitor/core';
import { BrowserRouter as Router, Routes, Route, Navigate } from 'react-router-dom';
import { AuthProvider, useAuth } from './contexts/AuthContext';
import { CallProvider } from './contexts/CallContext';
import { ThemeProvider } from './contexts/ThemeContext';
import { FeedbackProvider } from './contexts/FeedbackContext';
import { GenericPageSkeleton } from './components/SkeletonLoaders';
import { NfsePdfViewerHost } from './components/NfsePdfViewerModal';

// Route-level code splitting: only loads the active screen instead of all 23 pages up front
const Layout = lazy(() => import('./components/Layout'));
const Landing = lazy(() => import('./pages/Landing'));
const Login = lazy(() => import('./pages/Login'));
const Dashboard = lazy(() => import('./pages/Dashboard'));
const Clients = lazy(() => import('./pages/Clients'));
const ClientForm = lazy(() => import('./pages/ClientForm'));
const Employees = lazy(() => import('./pages/Employees'));
const EmployeeForm = lazy(() => import('./pages/EmployeeForm'));
const RoutesPage = lazy(() => import('./pages/RoutesPage'));
const Billing = lazy(() => import('./pages/Billing'));
const InvoicesPage = lazy(() => import('./pages/InvoicesPage'));
const ExpensesPage = lazy(() => import('./pages/ExpensesPage'));
const ReportsPage = lazy(() => import('./pages/ReportsPage'));
const SuppliesForm = lazy(() => import('./pages/SuppliesForm'));
const ProductsPage = lazy(() => import('./pages/ProductsPage'));
const Messages = lazy(() => import('./pages/Messages'));
const ClientPanel = lazy(() => import('./pages/ClientPanel'));
const OneOffJobs = lazy(() => import('./pages/OneOffJobs'));
const Settings = lazy(() => import('./pages/Settings'));
const PartnerStores = lazy(() => import('./pages/PartnerStores'));
const PartnerTechnicians = lazy(() => import('./pages/PartnerTechnicians'));
const VisitsHistory = lazy(() => import('./pages/VisitsHistory'));
const SubscriptionWall = lazy(() => import('./pages/SubscriptionWall'));
const SuperAdminPage = lazy(() => import('./pages/SuperAdminPage'));
const Agenda = lazy(() => import('./pages/Agenda'));
const TourPage = lazy(() => import('./pages/TourPage'));
const PublicQuotePage = lazy(() => import('./pages/PublicQuotePage'));
const LiveOperationsPage = lazy(() => import('./pages/LiveOperationsPage'));

const FullScreenLoader = () => (
  <div className="flex h-screen w-full flex-col items-center justify-center bg-[#2E0B5C] text-white">
    <div className="flex flex-col items-center space-y-5">
      <div className="relative flex h-16 w-16 items-center justify-center rounded-2xl bg-gradient-to-tr from-[#6B21A8] to-[#7C3AED] text-white shadow-xl shadow-purple-950/50 ring-4 ring-purple-400/25">
        <svg xmlns="http://www.w3.org/2000/svg" width="30" height="30" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" className="animate-spin">
          <path d="M21 12a9 9 0 1 1-6.219-8.56"/>
        </svg>
      </div>
      <div className="flex flex-col items-center space-y-1 text-center">
        <h3 className="text-lg font-bold text-white tracking-tight">RS Piscinas</h3>
        <p className="text-xs font-medium text-purple-200/80">Carregando...</p>
      </div>
    </div>
  </div>
);

const PageLoader = () => (
  <div className="w-full max-w-7xl mx-auto">
    <GenericPageSkeleton rows={5} />
  </div>
);

const ProtectedRoute = ({ children, allowedRoles }: { children: React.ReactNode, allowedRoles?: ('admin' | 'employee' | 'manager' | 'client')[] }) => {
  const { currentUser, userProfile, loading, isSubscriptionExpired } = useAuth();

  if (loading && (!userProfile || !currentUser)) {
    return <FullScreenLoader />;
  }
  if (!currentUser || !userProfile) return <Navigate to="/login" replace />;
  
  if (isSubscriptionExpired && userProfile.role !== 'client') {
    return (
      <Suspense fallback={<FullScreenLoader />}>
        <SubscriptionWall />
      </Suspense>
    );
  }

  if (allowedRoles && !allowedRoles.includes(userProfile.role)) {
    if (userProfile.role === 'client') return <Navigate to="/client-panel" replace />;
    return <Navigate to="/routes" replace />;
  }

  return <Suspense fallback={<PageLoader />}>{children}</Suspense>;
};

const RootRoute = () => {
  const { currentUser, userProfile, loading } = useAuth();
  
  if (loading) {
    return <FullScreenLoader />;
  }

  if (currentUser && userProfile) {
    if (userProfile.role === 'client') return <Navigate to="/client-panel" replace />;
    if (userProfile.role === 'employee') return <Navigate to="/routes" replace />;
    return <Navigate to="/dashboard" replace />;
  }
  
  if (Capacitor.isNativePlatform()) {
    return <Navigate to="/login" replace />;
  }
  
  return (
    <Suspense fallback={<FullScreenLoader />}>
      <Landing />
    </Suspense>
  );
};

export default function App() {
  const [gmpQuotaExceeded, setGmpQuotaExceeded] = React.useState(false);

  React.useEffect(() => {
    const handleQuotaExceeded = () => setGmpQuotaExceeded(true);
    window.addEventListener('gmp-quota-exceeded', handleQuotaExceeded);

    const params = new URLSearchParams(window.location.search);
    const paymentId = params.get('payment_id');
    const status = params.get('status');
    
    if (paymentId && status === 'approved') {
      console.log('Payment returned, syncing...');
      fetch('/api/sync-payment', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ payment_id: paymentId })
      }).then(res => res.json()).then(data => {
        if (data.success) {
          // Remove query params
          window.history.replaceState({}, document.title, window.location.pathname);
          // Reload to fetch new subscription state
          window.location.reload();
        }
      }).catch(err => console.error('Failed to sync payment:', err));
    }

    return () => {
      window.removeEventListener('gmp-quota-exceeded', handleQuotaExceeded);
    };
  }, []);
  
  return (
    <ThemeProvider>
      <FeedbackProvider>
        <AuthProvider>
          <CallProvider>
            {gmpQuotaExceeded && (
              <div className="bg-amber-50 border-b border-amber-200 text-amber-900 px-4 py-2.5 text-xs md:text-sm text-center sticky top-0 z-50 shadow-sm">
                <span>
                  Google Maps Platform quota reached. If you are the app owner, visit{' '}
                  <a
                    href="https://developers.google.com/maps/ai/ai-studio?utm_campaign=gmp_mcp_codeassist_v1_aistudio#quota_exceeded_errors"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="underline font-semibold text-amber-950 hover:text-amber-800"
                  >
                    maps developer site
                  </a>{' '}
                  for instructions to update your account.
                </span>
              </div>
            )}
            <Router>
              <Suspense fallback={<FullScreenLoader />}>
                <Routes>
                  <Route path="/login" element={<Login />} />
                  <Route path="/register" element={<Navigate to="/login" replace />} />
                  <Route path="/orcamento/:token" element={<PublicQuotePage />} />
                  
                  <Route path="/" element={<RootRoute />} />
                  <Route element={<ProtectedRoute><Layout /></ProtectedRoute>}>
                    <Route path="/dashboard" element={<ProtectedRoute allowedRoles={['admin', 'manager']}><Dashboard /></ProtectedRoute>} />
                    <Route path="operacao-ao-vivo" element={<ProtectedRoute allowedRoles={['admin', 'manager']}><LiveOperationsPage /></ProtectedRoute>} />
                    <Route path="clients" element={<ProtectedRoute allowedRoles={['admin', 'manager']}><Clients /></ProtectedRoute>} />
                    <Route path="clients/new" element={<ProtectedRoute allowedRoles={['admin', 'manager']}><ClientForm /></ProtectedRoute>} />
                    <Route path="clients/:id" element={<ProtectedRoute allowedRoles={['admin', 'manager']}><ClientForm /></ProtectedRoute>} />
                    <Route path="clients/:id/supplies" element={<ProtectedRoute allowedRoles={['admin', 'manager', 'employee']}><SuppliesForm /></ProtectedRoute>} />
                    <Route path="products" element={<ProtectedRoute allowedRoles={['admin', 'manager', 'employee']}><ProductsPage /></ProtectedRoute>} />
                    <Route path="messages" element={<ProtectedRoute allowedRoles={['admin', 'manager']}><Messages /></ProtectedRoute>} />
                    <Route path="agenda" element={<ProtectedRoute allowedRoles={['admin', 'manager']}><Agenda /></ProtectedRoute>} />
                    <Route path="employees" element={<ProtectedRoute allowedRoles={['admin', 'manager']}><Employees /></ProtectedRoute>} />
                    <Route path="employees/new" element={<ProtectedRoute allowedRoles={['admin']}><EmployeeForm /></ProtectedRoute>} />
                    <Route path="employees/:id" element={<ProtectedRoute allowedRoles={['admin']}><EmployeeForm /></ProtectedRoute>} />
                    <Route path="billing" element={<ProtectedRoute allowedRoles={['admin', 'manager']}><Billing /></ProtectedRoute>} />
                    <Route path="invoices" element={<ProtectedRoute allowedRoles={['admin', 'manager']}><InvoicesPage /></ProtectedRoute>} />
                    <Route path="expenses" element={<ProtectedRoute allowedRoles={['admin', 'manager']}><ExpensesPage /></ProtectedRoute>} />
                    <Route path="reports" element={<ProtectedRoute allowedRoles={['admin', 'manager']}><ReportsPage /></ProtectedRoute>} />
                    <Route path="routes" element={<ProtectedRoute allowedRoles={['admin', 'manager', 'employee']}><RoutesPage /></ProtectedRoute>} />
                    <Route path="visits" element={<ProtectedRoute allowedRoles={['admin', 'manager']}><VisitsHistory /></ProtectedRoute>} />
                    <Route path="one-off-jobs" element={<ProtectedRoute allowedRoles={['admin', 'manager']}><OneOffJobs /></ProtectedRoute>} />
                    <Route path="settings" element={<ProtectedRoute allowedRoles={['admin']}><Settings /></ProtectedRoute>} />
                    <Route path="partners" element={<ProtectedRoute allowedRoles={['admin', 'client']}><PartnerStores /></ProtectedRoute>} />
                    <Route path="technicians" element={<ProtectedRoute allowedRoles={['admin', 'client']}><PartnerTechnicians /></ProtectedRoute>} />
                    <Route path="client-panel" element={<ProtectedRoute allowedRoles={['client']}><ClientPanel /></ProtectedRoute>} />
                    <Route path="superadmin" element={<ProtectedRoute allowedRoles={['admin']}><SuperAdminPage /></ProtectedRoute>} />
                    <Route path="tour" element={<ProtectedRoute allowedRoles={['admin', 'manager']}><TourPage /></ProtectedRoute>} />
                  </Route>
                </Routes>
              </Suspense>
            </Router>
            <NfsePdfViewerHost />
          </CallProvider>
        </AuthProvider>
      </FeedbackProvider>
    </ThemeProvider>
  );
}
