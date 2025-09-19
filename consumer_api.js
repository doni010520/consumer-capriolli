const express = require('express');
const cors = require('cors');
const { createClient } = require('@supabase/supabase-js');
const crypto = require('crypto');
require('dotenv').config();

const app = express();
app.use(cors());
app.use(express.json());

// Função para gerar UUID sem dependência externa
function generateUUID() {
  return crypto.randomUUID();
}

// Configuração Supabase
const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_KEY
);

const API_TOKEN = process.env.API_TOKEN;

// Middleware de autenticação
const authenticateToken = (req, res, next) => {
  const authHeader = req.headers['xapikey'];
  const token = authHeader;

  if (!token || token !== API_TOKEN) {
    return res.status(401).json({
      statusCode: 401,
      reasonPhrase: 'Token inválido ou não fornecido'
    });
  }
  next();
};

// 1. ENDPOINT DE POLLING
app.get('/api/polling', authenticateToken, async (req, res) => {
  try {
    const { data: eventos, error } = await supabase
      .from('eventos_pedidos')
      .select('*')
      .eq('processado', false)
      .order('created_at', { ascending: true })
      .limit(10);

    if (error) throw error;

    const items = (eventos || []).map(evento => ({
      id: evento.id,
      orderId: evento.pedido_id,
      createdAt: evento.created_at,
      fullCode: evento.tipo_evento,
      code: evento.codigo_evento
    }));

    res.json({
      items: items,
      statusCode: 0,
      reasonPhrase: null
    });
  } catch (error) {
    console.error('Erro no polling:', error);
    res.status(500).json({
      items: [],
      statusCode: 500,
      reasonPhrase: error.message
    });
  }
});

// 2. ENDPOINT DE DETALHES DO PEDIDO
app.get('/api/order/:orderId', authenticateToken, async (req, res) => {
  try {
    const { orderId } = req.params;

    const { data: pedido, error: pedidoError } = await supabase
      .from('pedidos')
      .select('*')
      .eq('id', orderId)
      .single();

    if (pedidoError || !pedido) {
      throw new Error('Pedido não encontrado');
    }

    const { data: itens } = await supabase
      .from('pedido_itens')
      .select('*')
      .eq('pedido_id', orderId);

    const { data: config } = await supabase
      .from('configuracoes')
      .select('*')
      .single();

    const response = {
      item: {
        id: pedido.id,
        displayId: pedido.display_id || pedido.order_id.slice(-4),
        orderType: pedido.tipo,
        salesChannel: 'PARTNER',
        orderTiming: 'IMMEDIATE',
        createdAt: pedido.created_at,
        preparationStartDateTime: pedido.created_at,

        merchant: {
          id: config?.merchant_id || '2eff44c8-ff06-4507-8233-e3f72c4e59af',
          name: config?.merchant_name || 'Pizzaria Caprioli'
        },

        items: (itens || []).map((item, index) => ({
          id: item.id.toString(),
          index: index,
          name: item.nome_produto,
          externalCode: item.codigo_pdv,
          quantity: item.quantidade,
          unitPrice: parseFloat(item.preco_unitario),
          totalPrice: parseFloat(item.preco_total),
          observations: item.observacoes || '',
          options: item.opcoes || []
        })),

        total: {
          subTotal: parseFloat(pedido.total_items || 0),
          deliveryFee: parseFloat(pedido.taxa_entrega || 0),
          benefits: parseFloat(pedido.desconto || 0),
          orderAmount: parseFloat(pedido.total || 0),
          additionalFees: 0
        },

        payments: {
          prepaid: 0,
          pending: parseFloat(pedido.total || 0),
          methods: [{
            method: pedido.metodo_pagamento === 'pix' ? 'PIX' :
                   pedido.metodo_pagamento === 'dinheiro' ? 'CASH' : 'CREDIT',
            type: 'PENDING',
            currency: 'BRL',
            value: parseFloat(pedido.total || 0)
          }]
        },

        customer: {
          id: pedido.customer_id || generateUUID(),
          name: pedido.customer_name,
          phone: {
            number: pedido.customer_phone || '0000-0000',
            localizer: Math.random().toString(36).substring(2, 10),
            localizerExpiration: new Date(Date.now() + 3600000).toISOString()
          }
        }
      },
      statusCode: 0,
      reasonPhrase: null
    };

    if (pedido.tipo === 'DELIVERY') {
      response.item.delivery = {
        mode: 'DEFAULT',
        deliveredBy: 'MERCHANT',
        deliveryDateTime: new Date(Date.now() + 2700000).toISOString(),
        deliveryAddress: pedido.endereco_entrega || {
          country: 'BR',
          state: 'SP',
          city: 'São Paulo',
          streetName: 'Rua Exemplo',
          streetNumber: '123',
          neighborhood: 'Centro',
          postalCode: '00000-000'
        }
      };
    } else if (pedido.tipo === 'INDOOR') {
      response.item.indoor = {
        mode: 'TABLE',
        table: pedido.mesa_numero || '1',
        deliveryDateTime: pedido.created_at
      };
    }

    res.json(response);
  } catch (error) {
    console.error('Erro ao buscar detalhes:', error);
    res.status(500).json({
      item: null,
      statusCode: 500,
      reasonPhrase: error.message
    });
  }
});

// 3. ENDPOINT DE RECEPÇÃO DE DETALHES
app.post('/api/order/details', authenticateToken, async (req, res) => {
  try {
    const orderData = req.body;

    const totalItems = orderData.Total?.ItemsPrice?.Value || 0;
    const taxaEntrega = orderData.Total?.OtherFees?.Value || 0;
    const desconto = orderData.Total?.Discount?.Value || 0;
    const total = orderData.Total?.OrderAmount?.Value || 0;

    const { data: pedido, error: pedidoError } = await supabase
      .from('pedidos')
      .insert({
        order_id: orderData.Id,
        display_id: orderData.DisplayId,
        tipo: orderData.Type,
        status: 'CONFIRMED',
        customer_name: orderData.Customer?.Name,
        customer_phone: orderData.Customer?.Phone?.Number,
        customer_id: orderData.Customer?.Id,
        mesa_numero: orderData.Indoor?.table,
        total_items: totalItems,
        taxa_entrega: taxaEntrega,
        desconto: desconto,
        total: total,
        metodo_pagamento: orderData.Payments?.Methods?.[0]?.method,
        observacoes: orderData.ExtraInfo,
        endereco_entrega: orderData.Delivery?.DeliveryAddress || null
      })
      .select()
      .single();

    if (pedidoError) throw pedidoError;

    res.json({
      statusCode: 0,
      reasonPhrase: `Pedido ${orderData.Id} recebido com sucesso`
    });
  } catch (error) {
    console.error('Erro ao receber pedido:', error);
    res.status(500).json({
      statusCode: 500,
      reasonPhrase: error.message
    });
  }
});

// 4. ENDPOINT DE ATUALIZAÇÃO DE STATUS
app.post('/api/order/status', authenticateToken, async (req, res) => {
  try {
    const { orderId, status, justification } = req.body;

    const { error: updateError } = await supabase
      .from('pedidos')
      .update({ status: status })
      .eq('order_id', orderId);

    if (updateError) throw updateError;

    res.json({
      statusCode: 0,
      reasonPhrase: `Status do pedido ${orderId} atualizado para ${status}`
    });
  } catch (error) {
    console.error('Erro ao atualizar status:', error);
    res.status(500).json({
      statusCode: 500,
      reasonPhrase: error.message
    });
  }
});

// Health check
app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    port: process.env.PORT
  });
});

const PORT = process.env.PORT || 4500;
app.listen(PORT, () => {
  console.log(`API Consumer rodando na porta ${PORT}`);
  console.log(`Health check: http://localhost:${PORT}/health`);
  console.log(`Token configurado: ${API_TOKEN ? 'Sim' : 'Não'}`);
});
