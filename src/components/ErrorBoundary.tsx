import { Component, type ErrorInfo, type ReactNode } from 'react';
import { AlertTriangle } from 'lucide-react';

interface Props {
  children: ReactNode;
}

interface State {
  hasError: boolean;
  error: Error | null;
}

export class ErrorBoundary extends Component<Props, State> {
  public state: State = {
    hasError: false,
    error: null
  };

  public static getDerivedStateFromError(error: Error): State {
    return { hasError: true, error };
  }

  public componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    console.error('Uncaught error:', error, errorInfo);
  }

  public render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-screen bg-[#F5F4F9] dark:bg-[#0F0A1A] flex flex-col items-center justify-center p-4">
          <div className="rs-card p-8 max-w-md w-full text-center">
            <AlertTriangle className="w-16 h-16 text-red-500 mx-auto mb-4" />
            <h2 className="text-xl font-bold text-[#1E1B2E] dark:text-[#F4F1FA] mb-2">Ops, algo deu errado!</h2>
            <p className="text-[#6B6782] dark:text-[#A89EC0] mb-6">
              Ocorreu um erro inesperado no aplicativo. Tente limpar o cache do seu aplicativo ou recarregar a página.
            </p>
            <div className="bg-[#FAF9FC] dark:bg-[#1E1631] border border-[#E6E2F0] dark:border-[#2E2348] p-4 rounded-lg text-left overflow-auto text-xs text-red-600 dark:text-red-400 mb-6 max-h-32">
              {this.state.error?.message || 'Erro desconhecido'}
            </div>
            <button
              onClick={() => {
                localStorage.clear();
                sessionStorage.clear();
                if ('serviceWorker' in navigator) {
                  navigator.serviceWorker.getRegistrations().then(function(registrations) {
                    for (const registration of registrations) {
                      registration.unregister();
                    }
                  });
                }
                window.location.reload();
              }}
              className="w-full py-3 px-4 bg-[#6B21A8] text-white rounded-lg font-semibold hover:bg-[#581C87] transition-colors"
            >
              Limpar Cache e Recarregar
            </button>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}

export default ErrorBoundary;
