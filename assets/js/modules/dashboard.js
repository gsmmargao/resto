import { supabase } from '../supabase-client.js';
import { store } from '../store.js';
import { el, fmtMoney, fmtRelative, toast, confirmDialog } from '../utils.js';
import { renderMenuPanel, openItemModal } from './menu.js';
import { renderCartPanel, addToCart, clearCart, loadOrderIntoCart, updateItemLine } from './cart.js';
import { openTableActionModal, renderTablesView, loadTables, renderTablePicker } from './tables.js';
import { sendKOT } from './kot.js';
import { openCheckoutModal } from './billing.js';
import { navigate } from '../router.js';

let realtimeChannel = null;

export async function renderDashboard(root) {
  // FIX: Destroy old realtime channel to prevent stale closures
  unsubscribeRealtime(); 

  const isWaiter = store.state.member?.role === 'waiter';
  root.innerHTML = '';
  
  // FORCE INITIAL FETCH (No skipFetch logic, no race conditions)
  try {
      console.log("[Dashboard] Forcing initial fetch for tables & orders...");
      await Promise.all([loadTables(), refreshOpenOrders()]);
      console.log("[Dashboard] Data loaded. Tables found:", window.store.state.tables?.length || 0);
  } catch (e) {
      console.error("[Dashboard] Failed to load data on startup:", e);
  }

  const wrapper = el('div', { class: 'h-full flex flex-col' });

  // If a table is already selected, start in POS view, else start in Tables view
  const startView = store.state.cart.tableId ? 'pos' : 'tables';
  
  const subnav = el('div', { class: 'flex items-center gap-2 p-2 border-b border-slate-200 bg-white overflow-x-auto whitespace-nowrap shrink-0' }, [
    tab('Tables', 'tables', startView === 'tables'),
    tab('Orders', 'orders', startView === 'orders'),
    
    // NEW SHORTCUTS (Admin/Manager only)
    !isWaiter ? el('div', { class: 'w-px h-5 bg-slate-300 mx-1' }) : null,
    !isWaiter ? el('button', {
        class: 'px-3 py-1.5 rounded-lg text-sm font-semibold bg-blue-50 text-blue-700 hover:bg-blue-100 transition',
        onclick: () => navigate('reports', { tab: 'overview' })
    }, 'Overview') : null,
    !isWaiter ? el('button', {
        class: 'px-3 py-1.5 rounded-lg text-sm font-semibold bg-indigo-50 text-indigo-700 hover:bg-indigo-100 transition',
        onclick: () => navigate('reports', { tab: 'bills' })
    }, 'Bills') : null,
    // END NEW SHORTCUTS

    startView === 'pos' ? el('button', {
      class: 'px-3 py-1.5 rounded-lg text-sm font-medium bg-slate-100 hover:bg-slate-200 text-slate-700 ml-auto',
      onclick: () => {
        store.state.cart.tableId = null;
        navigate('dashboard');
      },
    }, '← Back to Tables') : null,
  ].filter(Boolean));

  const content = el('div', { class: 'flex-1 min-h-0 overflow-y-auto lg:overflow-hidden' });
  wrapper.appendChild(subnav);
  wrapper.appendChild(content);
  root.appendChild(wrapper);

  let current = startView;
  function switchView(v) {
    current = v;
    content.innerHTML = '';
    if (v === 'pos')    renderPOS(content);
    if (v === 'tables') renderTables(content);
    if (v === 'orders') renderOrders(content);
  }
  switchView(startView);

  function tab(label, key, active = false) {
    return el('button', {
      class: `px-3 py-1.5 rounded-lg text-sm font-medium ${active ? 'bg-indigo-600 text-white' : 'text-slate-700 hover:bg-slate-100'}`,
      onclick: (e) => {
        [...subnav.children].forEach(c => {
          if (c.tagName === 'BUTTON' && c.textContent !== '← Back to Tables') {
            c.className = c.className.replace('bg-indigo-600 text-white', 'text-slate-700 hover:bg-slate-100');
          }
        });
        e.currentTarget.className = 'px-3 py-1.5 rounded-lg text-sm font-medium bg-indigo-600 text-white';
        switchView(key);
      },
    }, label);
  }

  subscribeRealtime(() => {
    loadTables().then(() => { if (current === 'tables') renderTables(content); });
    refreshOpenOrders().then(() => { if (current === 'orders') renderOrders(content); });
  });

  // AUTO-DELETE EMPTY TAKEAWAYS (5 Minute Grace Period)
  setInterval(async () => {
        const now = new Date();
        const tables = window.store.state.tables || [];
        const openOrders = window.store.state.openOrders || [];

        // Find ghost takeaways
        const ghostTakeaways = tables.filter(t => {
            if (!t.is_takeaway) return false;
            if (!t.created_at) return false;
            
            const ageInMinutes = (now - new Date(t.created_at)) / 1000 / 60;
            if (ageInMinutes < 15) return false; // 15 min grace period for waiters

            const order = openOrders.find(o => o.table_id === t.id);
            
            // Rule 1: Table exists but has NO order
            if (!order) return true;

            // Rule 2: Order exists but is empty (₹0.00) and older than 15 mins
            if (Number(order.grand_total || 0) === 0) return true;

            // Rule 3: Order is billed but stuck for over 1 hour
            if (order.status === 'billed' && ageInMinutes > 60) return true;

            return false;
        });

        if (ghostTakeaways.length > 0) {
            console.log(`[Auto-Cleanup] Found ${ghostTakeaways.length} ghost takeaways. Deleting...`);
            for (const t of ghostTakeaways) {
                const order = openOrders.find(o => o.table_id === t.id);
                if (order) {
                    await supabase.from('order_items').delete().eq('order_id', order.id);
                    await supabase.from('kots').delete().eq('order_id', order.id);
                    await supabase.from('orders').delete().eq('id', order.id);
                }
                await supabase.from('dining_tables').delete().eq('id', t.id);
                
                // Remove from local memory
                window.store.state.tables = window.store.state.tables.filter(x => x.id !== t.id);
                window.store.state.openOrders = window.store.state.openOrders.filter(o => o.table_id !== t.id);
            }
            
            // Refresh the floor plan UI
            const root = document.getElementById('app-view');
            if (root && typeof renderTables === 'function') {
                await refreshOpenOrders();
                renderTables(root);
            }
        }
    }, 15000);, 15000); // Check every 15 seconds
}

async function refreshOpenOrders() {
  const outletId = store.state.outlet?.id;
  if (!outletId) return;
  const { data } = await supabase
    .from('orders')
    .select('id, order_number, table_id, table_name_snapshot, status, grand_total, placed_at, guest_count, customer_name, order_type, order_items(name_snapshot, quantity)')
    .eq('outlet_id', outletId)
    .in('status', ['open','in_kitchen','partially_ready','ready','served','billed','partially_paid'])
    .order('placed_at', { ascending: false });
  store.set('openOrders', data || []);

  // VALIDATION: Clear ghost cart if the order is no longer open/existing in the DB
  const currentCart = store.state.cart;
  if (currentCart && currentCart.orderId) {
      const orderExists = (data || []).some(o => o.id === currentCart.orderId);
      if (!orderExists) {
          console.log('[Cart Validation] Ghost order detected. The order was paid or deleted. Clearing cart.');
          if (typeof clearCart === 'function') {
              clearCart();
              window.dispatchEvent(new CustomEvent('cart:changed'));
          }
      }
  }
}

async function openOrderIntoCart(orderId, orderNumber, action = 'pos') {
  const loaded = await loadOrderIntoCart(orderId);
  if (!loaded) return;
  
  // Force cart to know we are in POS mode for this order
  const order = window.store.state.openOrders.find(o => o.id === orderId);
  if (order) {
      window.store.state.cart.orderId = orderId;
      window.store.state.cart.tableId = order.table_id;
      window.store.state.cart.orderType = order.order_type;
  }

  toast(`Order #${orderNumber} loaded`, 'success');
  navigate('dashboard');

  // If the user clicked "Generate Bill", open the checkout modal automatically
  if (action === 'checkout' || action === 'generate_bill') {
      setTimeout(() => {
          if (window.store.state.cashRegister) {
              // Pass 'true' only if action is 'generate_bill'
              openCheckoutModal(action === 'generate_bill');
          } else {
              toast('Open a shift first (Cash menu)', 'warn');
          }
      }, 300);
  }
}

function safeCheckout() {
  if (!store.state.cashRegister) { toast('Open a shift first (Cash menu)', 'warn'); return; }
  openCheckoutModal();
}

function renderPOS(root) {
  // NATURAL SCROLL LAYOUT
  // The entire page scrolls. The menu flows down, and the cart follows it.
  const layout = el('div', { 
    class: 'w-full flex flex-col lg:flex-row',
    style: 'height: 100dvh; max-height: 100dvh; overflow: hidden;'
  });
  
  // MENU PANEL (Takes remaining space, scrolls internally)
  const left = el('div', {
    class: 'w-full lg:flex-1 lg:border-r border-slate-200 min-w-0',
    style: 'height: calc(100vh - 120px); overflow-y: auto;'
  });
  
  // CART PANEL (Fixed 50% height on mobile, scrolls internally)
  const right = el('div', {
    class: 'w-full lg:w-[380px] xl:w-[420px] shrink-0 flex flex-col bg-white border-t lg:border-t-0 lg:border-l border-slate-200',
    style: 'height: calc(100vh - 120px); overflow: hidden; position: relative; display: flex; flex-direction: column;'
  });

  renderMenuPanel(left, { onAddItem: ({ item, variant, qty, notes, custom_price }) => addToCart({ item, variant, qty, notes, custom_price }) });

  const cartOpts = {
    onEditItem: (line) => {
        if (window.store?.state?.member?.role === 'owner') {
            if (window.toast) window.toast('Owner accounts cannot modify or remove items.', 'error');
            return;
        }

        const item = window.store.state.menuItems.find(m => String(m.id) === String(line.menuItemId));
        const variant = window.store.state.variants.find(v => v.id === line.variantId) || null;
        if (!item) { toast('Item not found', 'error'); return; }
        
        openItemModal(item, variant, line.qty, line.notes, true, (data) => {
            updateItemLine(line.id, data.qty, data.notes);
        });
    },
    onPickTable: () => renderTablePicker(document.body, (t) => {
      store.state.cart.tableId = t.id;
      window.dispatchEvent(new CustomEvent('cart:changed'));
      navigate('dashboard');
    }),
    onCheckout: safeCheckout,
    onSendKOT:  handleSendKOT,
    onClear:    async () => { 
      if (store.state.cart.orderId) {
        await supabase.from('orders').update({ status: 'cancelled' }).eq('id', store.state.cart.orderId);
        await loadTables(); // Refresh tables to turn green
      }
      clearCart(); 
      toast('Order cancelled & table cleared', 'info', 2000); 
    },
  };

  const paintCart = () => {
    if (!right.isConnected) return;
    right.innerHTML = '';
    renderCartPanel(right, cartOpts);
  };

  layout.appendChild(left);
  layout.appendChild(right);
  root.appendChild(layout);

  paintCart();
  requestAnimationFrame(paintCart);

  const onCartChanged = () => paintCart();
  window.addEventListener('cart:changed', onCartChanged);

  const watcher = setInterval(() => {
    if (!right.isConnected) {
      window.removeEventListener('cart:changed', onCartChanged);
      clearInterval(watcher);
    }
  }, 800);

  async function handleSendKOT() {
    const id = await sendKOT();
    if (id) { await loadTables(); await refreshOpenOrders(); }
  }
}


window.addEventListener('floorplan:reload', async () => {
    const content = document.getElementById('dashboard-content');
    if (content && typeof renderTables === 'function') {
        // FIX: Just draw the tables using local memory. Do NOT fetch from Supabase.
        renderTables(content);
    }
});

function renderTables(root) {
  renderTablesView(root, async (table, openOrder) => {
    if (openOrder) {
      // ALWAYS show the action modal (allows Take Order, View Bill, or Force Delete)
      openTableActionModal(table, openOrder, async (t, o, action) => {
        await openOrderIntoCart(o.id, o.order_number, action);
      });
    } else {
      const ok = await confirmDialog(`Start a new order at table ${table.name}?`, 'New order');
      if (ok) {
        clearCart();
        store.state.cart.orderType = 'dine_in';
        store.state.cart.tableId = table.id;
        window.dispatchEvent(new CustomEvent('cart:changed'));
        navigate('dashboard');
      }
    }
  });
}


// Listen for KOT edits to reload the active cart
window.addEventListener('order:reload', async (e) => {
    const orderId = e.detail;
    const order = window.store.state.openOrders.find(o => o.id === orderId);
    if (order) {
        await openOrderIntoCart(order.id, order.order_number);
    }
});

function renderOrders(root) {
  const orders = store.state.openOrders || [];
  const wrap = el('div', { class: 'h-full overflow-auto p-4 bg-slate-50' });
  if (!orders.length) {
    wrap.appendChild(el('div', { class: 'text-center text-slate-500 py-20 text-sm' }, 'No open orders'));
  } else {
    wrap.appendChild(el('div', { class: 'grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3' },
      orders.map(o => el('button', {
        class: 'text-left bg-white rounded-lg border border-slate-200 p-3 shadow-sm hover:border-indigo-400 hover:shadow-md transition',
        onclick: () => openOrderIntoCart(o.id, o.order_number),
      }, [
        el('div', { class: 'flex justify-between items-start' }, [
          el('div', {}, [
            el('div', { class: 'font-semibold text-slate-800' }, o.table_name_snapshot ? o.table_name_snapshot.split(' - ')[0] : `#${o.order_number}`),
            el('div', { class: 'text-xs text-slate-500 mt-0.5 capitalize' },
              `${o.order_type.replace('_',' ')}${o.table_name_snapshot ? ' • ' + o.table_name_snapshot.split(' - ')[0] : ''}`),
          ]),
          el('span', { class: 'text-xs px-2 py-0.5 rounded-full bg-slate-100 text-slate-700 capitalize' },
            o.status.replace('_',' ')),
        ]),
        el('div', { class: 'mt-2 space-y-1' }, (o.order_items || []).map(it => el('div', { class: 'text-xs text-slate-600 truncate' }, `${it.quantity}x ${it.name_snapshot}`))),
        el('div', { class: 'flex justify-between items-end mt-3' }, [
          el('div', { class: 'text-lg font-semibold text-slate-900' }, fmtMoney(o.grand_total || 0)),
          el('div', { class: 'text-xs text-slate-500' }, fmtRelative(o.placed_at) + ' ago'),
        ]),
      ])),
    ));
  }
  root.appendChild(wrap);
}

function subscribeRealtime(onChange) {
  if (realtimeChannel) return;
  const outletId = store.state.outlet?.id;
  if (!outletId) return;

  realtimeChannel = supabase
    .channel('pos-live')
    .on('postgres_changes', { event: '*', schema: 'public', table: 'orders',        filter: `outlet_id=eq.${outletId}` }, onChange)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'dining_tables', filter: `outlet_id=eq.${outletId}` }, onChange)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'kots',          filter: `outlet_id=eq.${outletId}` }, onChange)
    .subscribe();
}

export function unsubscribeRealtime() {
  if (realtimeChannel) { supabase.removeChannel(realtimeChannel); realtimeChannel = null; }
}
