import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { createBrowserRouter, Navigate, RouterProvider } from 'react-router';
import './styles.css';
import { AuthProvider } from './auth/AuthProvider';
import { LoginPage } from './pages/LoginPage';
import { MemberShell, Placeholder, StudentShell } from './pages/Shells';

const router = createBrowserRouter([
  { path: '/', element: <Navigate to="/login" replace /> },
  { path: '/login', element: <LoginPage /> },
  {
    element: <MemberShell />,
    children: [
      {
        path: '/teacher/materials',
        element: (
          <Placeholder
            title="PDF 교재함"
            note="M1에서 구현합니다. 교재 업로드·크롭 작업실이 여기에 들어갑니다."
          />
        ),
      },
      {
        path: '/teacher/blocks',
        element: <Placeholder title="블록 보관함" note="M1에서 구현합니다." />,
      },
      {
        path: '/director/live',
        element: <Placeholder title="원장 관제" note="M6에서 구현합니다." />,
      },
    ],
  },
  {
    element: <StudentShell />,
    children: [
      {
        path: '/learn',
        element: <Placeholder title="오늘 수업" note="배정된 문제는 M1 후반에서 표시합니다." />,
      },
    ],
  },
]);

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <AuthProvider>
      <RouterProvider router={router} />
    </AuthProvider>
  </StrictMode>,
);
