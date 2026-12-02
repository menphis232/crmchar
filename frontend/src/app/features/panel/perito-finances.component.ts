import { Component, OnInit, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { LucideReceipt, LucideWallet } from '@lucide/angular';
import { PeritoPaymentItem, PeritoService } from '../../core/api.service';

/**
 * Finanzas del perito: pagos que la gestoría le ha hecho.
 * Muestra solo concepto (trámite), monto, fecha y comprobante. Nada del cliente.
 */
@Component({
  selector: 'app-perito-finances',
  standalone: true,
  imports: [CommonModule, LucideWallet, LucideReceipt],
  templateUrl: './perito-finances.component.html',
  styleUrls: ['./perito-finances.component.css'],
})
export class PeritoFinancesComponent implements OnInit {
  private peritoService = inject(PeritoService);

  loading = signal(true);
  error = signal('');
  items = signal<PeritoPaymentItem[]>([]);
  totalPaid = signal(0);
  count = signal(0);

  ngOnInit() {
    this.load();
  }

  load() {
    this.loading.set(true);
    this.error.set('');
    this.peritoService.getPayments().subscribe({
      next: (res) => {
        this.items.set(res.items);
        this.totalPaid.set(res.totals.totalPaid);
        this.count.set(res.totals.count);
        this.loading.set(false);
      },
      error: () => {
        this.error.set('No se pudieron cargar tus pagos. Intenta de nuevo.');
        this.loading.set(false);
      },
    });
  }
}
