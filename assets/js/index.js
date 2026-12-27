    const escapeHtml = text => String(text).replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
    async function renderAllocationChart() {
      const container = document.querySelector('#allocationChart');
      if (!container) return;

      const [response, snapshot] = await Promise.all([
        fetch('/api/config', { cache: 'no-store' }),
        PortfolioSnapshot.load()
      ]);
      if (!response.ok) throw new Error('统一配置加载失败');
      const config = await response.json();
      const assets = config.portfolio.assets;
      container.closest('.overview').style.setProperty('--asset-count', assets.length);
      document.querySelector('#allocationStats').innerHTML = assets.map(asset => asset.link
        ? `<a class="stat" href="${asset.link}"><span class="stat-label">${escapeHtml(asset.name)}</span><span class="stat-value">${asset.ratio}<small>%</small></span></a>`
        : `<div class="stat"><span class="stat-label">${escapeHtml(asset.name)}</span><span class="stat-value">${asset.ratio}<small>%</small></span></div>`).join('');

      const bondFundCount = config.bonds.categories.reduce((total, category) => total + category.funds.length, 0);
      const roleDetails = {
        stocks: {
          role: '长期增长引擎',
          description: '通过配置的基金与长持个股分散配置。',
          scale: `${config.stockFunds.items.length} 个配置标的`
        },
        bonds: {
          role: '组合稳定器',
          description: '分散不同久期与信用类型，降低组合波动，提供稳定底盘。',
          scale: `${config.bonds.categories.length} 类 · ${bondFundCount} 只基金`
        },
        cash: {
          role: '安全垫',
          description: '以不同期限的存款保持确定性与流动性，为市场回撤预留机会资金。',
          scale: `${config.cash.deposits.length} 个期限`
        },
        gold: {
          role: '危机对冲仓',
          description: '以黄金补充股债现金之外的风险来源，作为长期分散配置。',
          scale: `${config.gold.items.length} 只基金`
        },
        strategies: {
          role: '卫星策略仓',
          description: '承载美元备用金、混债、量化、行业与波段机会，补充核心配置。',
          scale: `${config.multiStrategy.items.length} 个策略 · ${(config.multiStrategy.usdReserves || []).length} 个备用金期限`
        }
      };

      document.querySelector('#roleMap').innerHTML = assets.map(asset => {
        const detail = roleDetails[asset.id] || {
          role: '组合配置',
          description: '作为长期资产配置的一部分，按目标比例定期再平衡。',
          scale: '查看详细配置'
        };
        const content = `<div class="role-card-header"><h3>${escapeHtml(asset.name)}</h3><span class="role-tag">${detail.role}</span></div><p class="role-description">${detail.description}</p><div class="role-card-footer"><span>${detail.scale}</span><span class="role-link">查看配置 →</span></div>`;
        return asset.link
          ? `<a class="role-card" href="${asset.link}" style="--asset-color: ${asset.color}">${content}</a>`
          : `<div class="role-card" style="--asset-color: ${asset.color}">${content}</div>`;
      }).join('');

      const snapshotSummary = PortfolioSnapshot.summarize(config, snapshot);
      const snapshotOutput = document.querySelector('#portfolioSnapshotOverview');
      if (!snapshotSummary.complete) {
        const issues = (snapshotSummary.issues || []).map(issue => `<li>${escapeHtml(issue)}</li>`).join('');
        snapshotOutput.innerHTML = `<div class="snapshot-empty">持仓数据待补充${issues ? `<ul>${issues}</ul>` : ''}</div>`;
      } else {
        document.querySelector('#snapshotSubtitle').textContent = `${snapshot.asOf} 持仓快照`;
        const statusFor = (asset, ratio) => {
          if (asset.id === 'strategies') return ratio <= asset.ratio ? { label: '正常', attention: false } : { label: '超过上限', attention: true };
          const tolerance = asset.ratio <= 5 ? 1 : 5;
          if (ratio < asset.ratio - tolerance) return { label: '偏低', attention: true };
          if (ratio > asset.ratio + tolerance) return { label: '偏高', attention: true };
          return { label: '正常', attention: false };
        };
        const cards = assets.map(asset => {
          const category = snapshotSummary.categories[asset.id];
          const ratio = snapshotSummary.total > 0 ? category.holding / snapshotSummary.total * 100 : 0;
          const status = statusFor(asset, ratio);
          return `<a class="snapshot-card" href="${asset.link}"><span>${escapeHtml(asset.name)}</span><strong>${AmountPrivacy.html(PortfolioSnapshot.formatAmount(category.holding, 'W'))}</strong><small class="${status.attention ? 'attention' : ''}">${ratio.toFixed(1)}% · ${status.label}</small></a>`;
        }).join('');
        snapshotOutput.innerHTML = `<div class="snapshot-total"><span>组合当前总持仓</span><strong>${AmountPrivacy.html(PortfolioSnapshot.formatAmount(snapshotSummary.total, 'W'))}</strong></div><div class="snapshot-grid">${cards}</div>${(snapshotSummary.issues || []).length ? `<ul>${snapshotSummary.issues.map(issue => `<li>${escapeHtml(issue)}</li>`).join('')}</ul>` : ''}`;
      }
      document.querySelector('#portfolioCapacityOverview').innerHTML = PortfolioSnapshot.capacity(config, snapshot, {
        id: 'portfolioCapacityTitle',
        title: '组合仓位满度'
      });

      const centerX = 260;
      const centerY = 260;
      const radius = 112;
      const lineStartRadius = radius + 22;
      const lineElbowRadius = radius + 54;
      const pointOnCircle = (angle, distance) => {
        const radians = angle * Math.PI / 180;
        return {
          x: centerX + Math.cos(radians) * distance,
          y: centerY + Math.sin(radians) * distance
        };
      };
      const arcPath = (startAngle, endAngle) => {
        const start = pointOnCircle(startAngle, radius);
        const end = pointOnCircle(endAngle, radius);
        const largeArc = endAngle - startAngle > 180 ? 1 : 0;
        return `M ${start.x.toFixed(2)} ${start.y.toFixed(2)} A ${radius} ${radius} 0 ${largeArc} 1 ${end.x.toFixed(2)} ${end.y.toFixed(2)}`;
      };

      let angle = -90;
      const slices = assets.map((asset, index) => {
        const sweep = asset.ratio * 3.6;
        const midAngle = angle + sweep / 2;
        const startAngle = angle;
        const endAngle = angle + sweep;
        angle += sweep;
        return { asset, index, midAngle, startAngle, endAngle };
      });

      const layoutLabels = side => {
        const top = 98;
        const bottom = 422;
        const minimumGap = 38;
        const items = slices
          .filter(slice => (Math.cos(slice.midAngle * Math.PI / 180) >= 0 ? 'right' : 'left') === side)
          .map(slice => ({ slice, naturalY: pointOnCircle(slice.midAngle, lineElbowRadius).y }))
          .sort((a, b) => a.naturalY - b.naturalY);

        items.forEach((item, position) => {
          item.y = Math.max(item.naturalY, position === 0 ? top : items[position - 1].y + minimumGap);
        });
        if (items.length && items[items.length - 1].y > bottom) {
          const overflow = items[items.length - 1].y - bottom;
          items.forEach(item => { item.y -= overflow; });
        }
        return items;
      };
      const labelPositions = new Map(
        [...layoutLabels('left'), ...layoutLabels('right')].map(item => [item.slice.index, item.y])
      );

      const segments = slices.map(slice => {
        const { asset, index } = slice;
        return `<path class="allocation-segment ${asset.link ? 'clickable' : ''}" d="${arcPath(slice.startAngle, slice.endAngle)}" stroke="${asset.color}" data-asset-index="${index}" ${asset.link ? 'tabindex="0" role="link"' : ''}><title>${escapeHtml(asset.name)} ${asset.ratio}%${asset.link ? ' (点击查看详情)' : ''}</title></path>`;
      }).join('');
      const labels = slices.map(slice => {
        const { asset, index } = slice;
        const lineStart = pointOnCircle(slice.midAngle, lineStartRadius);
        const elbow = pointOnCircle(slice.midAngle, lineElbowRadius);
        const isRight = Math.cos(slice.midAngle * Math.PI / 180) >= 0;
        const labelY = labelPositions.get(index);
        const lineEndX = isRight ? 414 : 106;
        const labelX = isRight ? 424 : 96;
        const anchor = isRight ? 'start' : 'end';
        const points = `${lineStart.x.toFixed(1)},${lineStart.y.toFixed(1)} ${elbow.x.toFixed(1)},${labelY.toFixed(1)} ${lineEndX},${labelY.toFixed(1)}`;
        return `<g class="allocation-label-group" style="--asset-color:${asset.color}" data-asset-index="${index}"><polyline class="allocation-label-line" points="${points}"></polyline><text class="allocation-label" x="${labelX}" y="${(labelY + 5).toFixed(1)}" text-anchor="${anchor}">${escapeHtml(asset.name)}<tspan class="allocation-label-value" dx="8">${asset.ratio}%</tspan></text></g>`;
      }).join('');

      container.innerHTML = `<svg class="allocation-chart" viewBox="0 0 520 520" role="img" aria-label="资产配置比例环形图"><circle class="allocation-track" cx="${centerX}" cy="${centerY}" r="${radius}"></circle>${segments}${labels}<text class="allocation-center-kicker" x="${centerX}" y="${centerY - 9}" text-anchor="middle">目标配置</text><text class="allocation-center-value" x="${centerX}" y="${centerY + 21}" text-anchor="middle">100<tspan>%</tspan></text><text class="allocation-center-note" x="${centerX}" y="${centerY + 43}" text-anchor="middle">${assets.length} 类资产</text></svg>`;

      container.querySelectorAll('[data-asset-index]').forEach(element => {
        const activate = () => {
          const index = parseInt(element.getAttribute('data-asset-index'));
          const asset = assets[index];
          if (asset.link) {
            window.ScrollRestoration.navigate(asset.link);
          }
        };
        element.addEventListener('click', activate);
        element.addEventListener('keydown', event => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            activate();
          }
        });
        const setActive = active => {
          container.querySelectorAll(`[data-asset-index="${element.getAttribute('data-asset-index')}"]`)
            .forEach(peer => peer.classList.toggle('is-active', active));
        };
        element.addEventListener('mouseenter', () => setActive(true));
        element.addEventListener('mouseleave', () => setActive(false));
        element.addEventListener('focus', () => setActive(true));
        element.addEventListener('blur', () => setActive(false));
      });

      window.ScrollRestoration.restoreAfterRender();
    }

    renderAllocationChart().catch(error => {
      document.querySelector('#allocationChart').textContent = `${error.message}，请通过本地服务访问。`;
    });
