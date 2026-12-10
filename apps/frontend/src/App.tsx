import React from 'react';
import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';
import { AuthProvider } from './context/AuthContext.js';
import { SyncProvider } from './context/SyncContext.js';
import { ProtectedRoute } from './components/auth/ProtectedRoute.js';
import { LoginPage } from './pages/LoginPage.js';
import { RegisterPage } from './pages/RegisterPage.js';
import { DashboardPage } from './pages/DashboardPage.js';
import { PwaShellNotice } from './components/pwa/PwaShellNotice.js';

const FocusPage = React.lazy(() => import('./pages/FocusPage.js').then(module => ({ default: module.FocusPage })));
const SubjectPage = React.lazy(() => import('./pages/SubjectPage.js').then(module => ({ default: module.SubjectPage })));
const QuizPage = React.lazy(() => import('./pages/QuizPage.js').then(module => ({ default: module.QuizPage })));
const StatisticsPage = React.lazy(() => import('./pages/StatisticsPage.js').then(module => ({ default: module.StatisticsPage })));

export const App: React.FC = () => {
  return (
    <BrowserRouter>
      <AuthProvider>
        <SyncProvider>
          <React.Suspense fallback={<p role="status" className="p-6">Carregando página…</p>}>
            <Routes>
              {/* Rotas Públicas de Autenticação */}
              <Route path="/login" element={<LoginPage />} />
              <Route path="/register" element={<RegisterPage />} />

              {/* Rotas Privadas Protegidas (Etapa 3) */}
              <Route path="/" element={<ProtectedRoute><DashboardPage /></ProtectedRoute>} />
              <Route path="/foci/:id" element={<ProtectedRoute><FocusPage /></ProtectedRoute>} />
              <Route path="/subjects/:id" element={<ProtectedRoute><SubjectPage /></ProtectedRoute>} />
              <Route path="/quiz" element={<ProtectedRoute><QuizPage /></ProtectedRoute>} />
              <Route path="/quiz/sessions/:id" element={<ProtectedRoute><QuizPage /></ProtectedRoute>} />

              <Route path="/flashcards" element={<Navigate to="/quiz" replace />} />

              <Route path="/estatisticas" element={<ProtectedRoute><StatisticsPage /></ProtectedRoute>} />

              {/* Fallback */}
              <Route path="*" element={<Navigate to="/" replace />} />
            </Routes>
          </React.Suspense>
          <PwaShellNotice />
        </SyncProvider>
      </AuthProvider>
    </BrowserRouter>
  );
};

export default App;
