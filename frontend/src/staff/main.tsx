import React from 'react';
import { createRoot } from 'react-dom/client';
import CssBaseline from '@mui/material/CssBaseline';
import StaffApp from './StaffApp';

const root = document.getElementById('root');
if (!root) throw new Error('Staff application root is missing');
createRoot(root).render(<React.StrictMode><CssBaseline /><StaffApp /></React.StrictMode>);
