import type { RouteObject } from 'react-router-dom'
import { App } from '@/App'
import { LeaveGuardProvider } from '@/components/LeaveGuardProvider'
import { AuthProvider } from '@/contexts/AuthContext'

// One catch-all route around App's own <Routes>. A data router is what makes
// navigation blockable (see LeaveGuardProvider); nothing here uses loaders.
export const appRoutes: RouteObject[] = [{
  path: '*',
  element: <AuthProvider><LeaveGuardProvider><App /></LeaveGuardProvider></AuthProvider>,
}]
