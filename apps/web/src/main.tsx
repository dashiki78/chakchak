import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { createBrowserRouter, Navigate, RouterProvider } from 'react-router';
import './styles.css';
import { AuthProvider } from './auth/AuthProvider';
import { LoginPage } from './pages/LoginPage';
import { MemberShell, StudentShell } from './pages/Shells';
import { MaterialsPage } from './pages/MaterialsPage';
import { CropWorkshopPage } from './pages/CropWorkshopPage';
import { BlocksPage } from './pages/BlocksPage';
import { BlockEditorPage } from './pages/BlockEditorPage';
import { LearnPage } from './pages/LearnPage';
import { DevicesPage } from './pages/DevicesPage';
import { SessionsPage } from './pages/SessionsPage';
import { SessionPlanPage } from './pages/SessionPlanPage';
import { NewBlockPage } from './pages/NewBlockPage';
import { SessionLivePage } from './pages/SessionLivePage';
import { AnnotatePage } from './pages/AnnotatePage';
import { DirectorLivePage } from './pages/DirectorLivePage';
import { SessionReportPage } from './pages/SessionReportPage';

const router = createBrowserRouter([
  { path: '/', element: <Navigate to="/login" replace /> },
  { path: '/login', element: <LoginPage /> },
  {
    element: <MemberShell />,
    children: [
      { path: '/teacher/sessions', element: <SessionsPage /> },
      { path: '/teacher/sessions/:sessionId', element: <SessionPlanPage /> },
      { path: '/teacher/sessions/:sessionId/live', element: <SessionLivePage /> },
      { path: '/teacher/sessions/:sessionId/annotate', element: <AnnotatePage /> },
      { path: '/teacher/sessions/:sessionId/report', element: <SessionReportPage /> },
      { path: '/teacher/devices', element: <DevicesPage /> },
      { path: '/teacher/materials', element: <MaterialsPage /> },
      { path: '/teacher/materials/:textbookId', element: <CropWorkshopPage /> },
      { path: '/teacher/blocks', element: <BlocksPage /> },
      { path: '/teacher/blocks/new/:kind', element: <NewBlockPage /> },
      { path: '/teacher/blocks/:versionId', element: <BlockEditorPage /> },
      { path: '/director/live', element: <DirectorLivePage /> },
    ],
  },
  {
    element: <StudentShell />,
    children: [{ path: '/learn', element: <LearnPage /> }],
  },
]);

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <AuthProvider>
      <RouterProvider router={router} />
    </AuthProvider>
  </StrictMode>,
);
